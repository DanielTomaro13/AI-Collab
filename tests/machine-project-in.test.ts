import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Refused } from '../src/server/machines/line.js';
import { insideName, isLeaf } from '../src/server/machines/project/inside.js';
import { isMediaName } from '../src/server/machines/project/look-at-mac.js';
import { CHANGE_LIMITS } from '../src/shared/changes.js';
import { holds, read, shopGround, write, type Files, type ShopGround } from './project-ground.js';

const MARK = 'marker-4711';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from(MARK), Buffer.from([0, 0xff])]);
/** In pieces, so that nobody takes it for a true one. */
const KEY = ['sk', 'ant', 'api03', 'Zq8'.repeat(30)].join('-');
const SHOP: Files = { 'src/cart.ts': 'one\n', 'README.md': 'Shop\n' };

const git = (folder: string, ...args: string[]): string => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8' }).trim();
/** Why an answer does not begin, in words. */
const refused = (t: ShopGround, o?: Parameters<ShopGround['begin']>[1]): Promise<{ why?: string; message: string }> =>
  t.begin('claude', o).then(() => ({ message: 'It began.' }), (error: Error & { why?: string }) => ({ why: error.why, message: error.message }));
const NOT_IN = '“shop” could not be put in. Nothing was asked.';

describe('what goes in', () => {
  it('goes in with the next question, and says what stayed out', async () => {
    const t = shopGround({ ...SHOP, 'empty/below/': '', 'node_modules/x/index.js': 'x', '.env': 'A=1\n' });
    fs.symlinkSync('/etc', path.join(t.mac, 'elsewhere'));
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted', name: 'shop', isUnseen: false });
    expect(fs.existsSync(t.basesDir)).toBe(false);
    const { begun } = await t.begin();
    expect(begun?.here).toEqual({
      name: 'shop', files: 2, notes: ['In: 2 files of “shop”. Left out: 1 that may hold passwords or keys, `node_modules`, 1 link.'],
    });
    expect(begun?.told).toMatchObject({ inside: 'shop', suggests: true, hasMedia: false, files: 2, putAt: t.clock.now() });
    expect(read(t.inside())).toEqual({ 'README.md': 'Shop\n', 'src/cart.ts': 'one\n' });
    expect(fs.statSync(t.inside('empty/below')).isDirectory()).toBe(true);
    expect(fs.readdirSync(t.inside('empty/below'))).toEqual([]);
    expect(t.doing).toEqual(['Putting in a copy of “shop”']);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'in', inside: 'shop', putIn: { files: 2 }, isUnseen: false });
    expect(fs.readdirSync(t.work()).sort()).toEqual(['from-you', 'results', 'shop']);
  });

  const closed: Record<string, Files> = {
    'an .env': { '.env': MARK },
    'an .env further down': { 'app/.env.local': MARK },
    'a private key by its name': { 'id_rsa': MARK },
    'the history': { '.git/config': MARK },
    'the settings of an AI': { '.claude/settings.json': MARK },
    'a text with a key': { 'src/config.ts': `const key = '${KEY}'; // ${MARK}\n` },
    'a text named as a picture': { 'logo.png': `password: ${MARK}\n` },
    'a text named as a picture that begins like one': { 'logo.bmp': `BM password: ${MARK}\n` },
    'a picture': { 'logo.png': PNG },
    'something else that is no text': { 'shop.db': Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(MARK)]) },
  };
  it.each(Object.keys(closed))('leaves out %s', async (what) => {
    const t = shopGround({ ...SHOP, ...closed[what] });
    const { begun } = await t.begin();
    expect(begun?.here.files).toBe(2);
    expect(begun?.here.notes[0]).toContain('Left out: ');
    expect(holds(t.config.paths.machinesDir, MARK)).toBe(false);
    expect(holds(t.basesDir, MARK)).toBe(false);
    expect(git(t.inside(), 'log', '-p', '--all')).not.toContain(MARK);
  });

  it('leaves out what a link leads to', async () => {
    const t = shopGround(SHOP);
    write(t.root, { 'elsewhere/secret.txt': MARK });
    fs.symlinkSync(path.join(t.root, 'elsewhere'), path.join(t.mac, 'folder'));
    fs.symlinkSync(path.join(t.root, 'elsewhere/secret.txt'), path.join(t.mac, 'file.txt'));
    const { begun } = await t.begin();
    expect(begun?.here.notes).toEqual(['In: 2 files of “shop”. Left out: 2 links.']);
    expect(holds(t.config.paths.machinesDir, MARK)).toBe(false);
  });

  it('takes pictures only with a yes for them, and then no text that looks like one', async () => {
    const t = shopGround({ ...SHOP, 'logo.png': PNG, 'notes.png': `password: ${MARK}\n`, 'notes.bmp': `BM password: ${MARK}\n`, 'song.mp3': PNG }, { media: true });
    const { begun } = await t.begin();
    expect(begun?.here).toMatchObject({ files: 3, notes: ['In: 3 files of “shop”. Left out: 3 that are not text.'] });
    expect(begun?.told.hasMedia).toBe(true);
    expect(fs.readFileSync(t.inside('logo.png')).equals(PNG)).toBe(true);
    expect(fs.readdirSync(t.inside()).sort()).toEqual(['.git', 'README.md', 'logo.png', 'src']);
    // It is nothing that the app compares, so it is not kept on the Mac a second time.
    expect(holds(t.basesDir, MARK)).toBe(false);
  });

  it('keeps the mark that a file may be started', async () => {
    const t = shopGround({ ...SHOP, 'run.sh': '#!/bin/sh\n' });
    fs.chmodSync(path.join(t.mac, 'run.sh'), 0o755);
    await t.begin();
    expect(fs.statSync(t.inside('run.sh')).mode & 0o111).not.toBe(0);
    expect(fs.statSync(t.inside('README.md')).mode & 0o111).toBe(0);
  });

  it('begins a history with how it is on the Mac, and lays what waits on the card on top', async () => {
    const t = shopGround({ ...SHOP, 'old.ts': 'old\n' });
    await t.answer((folder) => {
      write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n' });
      fs.rmSync(path.join(folder, 'old.ts'));
    });
    expect(t.names()).toEqual(['new.ts', 'old.ts', 'src/cart.ts']);
    await t.lose();
    await t.project.change(t.threadId, { putAgain: true });
    const { begun, answer } = await t.begin('grok');
    expect(read(t.inside())).toEqual({ 'README.md': 'Shop\n', 'new.ts': 'new\n', 'src/cart.ts': 'two\n' });
    expect(git(t.inside(), 'log', '--format=%an %ae %s')).toBe('Workspace workspace@localhost As it was on your Mac');
    expect(git(t.inside(), 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(git(t.inside(), 'status', '--short').split('\n').map((line) => line.trim()).sort()).toEqual(['?? new.ts', 'D old.ts', 'M src/cart.ts']);
    expect(begun?.told.waiting).toEqual({ inBase: ['old.ts', 'src/cart.ts'], others: 1 });
    // They are where they were, by those who made them, and nothing of it is new.
    expect(await t.end(answer)).toMatchObject({ changed: [], problem: null });
    expect(t.file('src/cart.ts')?.by.map(({ agent }) => agent)).toEqual(['claude']);
  });

  it('puts nothing in without a yes', async () => {
    const t = shopGround(SHOP, { isChosen: false });
    expect((await t.begin()).begun).toBeNull();
    await t.project.choose(t.threadId, { project: t.shop.id, media: false, suggests: true });
    await t.project.takeOut(t.threadId);
    expect((await t.begin()).begun).toBeNull();
    expect(holds(t.config.paths.machinesDir, 'cart.ts')).toBe(false);
  });

  it('ends an answer for which it goes in while the owner takes it out', async () => {
    const t = shopGround(SHOP);
    t.lies.fill = (line) => async (...asked) => {
      await t.project.takeOut(t.threadId);
      return line.fill(...asked);
    };
    expect(await refused(t)).toEqual({ why: 'taken', message: 'You took “shop” out of the workspace.' });
    expect(fs.readdirSync(t.work()).sort()).toEqual(['from-you', 'results']);
    expect(t.rows.base(t.threadId).size).toBe(0);
    expect(fs.readdirSync(t.basesDir)).toEqual([]);
    t.lies = {};
    expect((await t.begin()).begun).toBeNull();
    expect(holds(t.config.paths.machinesDir, 'cart.ts')).toBe(false);
  });

  it('ends as the signal says, and deletes what lies there before the next answer', async () => {
    const t = shopGround(SHOP);
    const stop = new AbortController();
    t.lies.walk = () => async () => {
      stop.abort(new Error('Stopped by the owner'));
      throw stop.signal.reason;
    };
    expect((await refused(t, { signal: stop.signal })).message).toBe('Stopped by the owner');
    expect(fs.readdirSync(t.work()).filter((name) => name.endsWith('.part'))).toHaveLength(1);
    t.lies = {};
    await t.begin();
    expect(fs.readdirSync(t.work()).sort()).toEqual(['from-you', 'results', 'shop']);
    expect(t.rows.get(t.threadId)?.leaves).toEqual([]);
  });
});

describe('a copy that is not whole', () => {
  const wrong: Record<string, (t: ShopGround) => void> = {
    'one file was refused': (t) => {
      t.lies.fill = (line) => async (base, files, o) => {
        await line.fill(base, files.slice(1), o);
        return [{ path: files[0]!.path, why: 'not_allowed' }];
      };
    },
    'one file did not arrive, and nobody said so': (t) => {
      t.lies.fill = (line) => (base, files, o) => line.fill(base, files.slice(1), o);
    },
    'one file is another one': (t) => {
      t.lies.fill = (line) => (base, files, o) => line.fill(base, files.map((file) => ({ ...file, data: Buffer.from('other') })), o);
    },
    'something else lies there as well': (t) => {
      t.lies.fill = (line) => (base, files, o) => line.fill(base, [...files, { path: 'src/more.ts', data: Buffer.from('more'), mayRun: false }], o);
    },
    'it does not get its name': (t) => {
      t.lies.run = (line) => (job, command, o) => line.run(job, command.includes('mv --') ? 'exit 1' : command, o);
    },
  };
  it.each(Object.keys(wrong))('is not used: %s', async (what) => {
    const t = shopGround(SHOP);
    wrong[what]!(t);
    expect(await refused(t)).toEqual({ why: 'project', message: NOT_IN });
    expect(fs.readdirSync(t.work()).sort()).toEqual(['from-you', 'results']);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted' });
    expect(t.rows.base(t.threadId).size).toBe(0);
    t.lies = {};
    expect((await t.begin()).begun?.here.files).toBe(2);
    expect(read(t.inside())).toEqual({ 'README.md': 'Shop\n', 'src/cart.ts': 'one\n' });
  });

  it('is deleted before the next answer when the line broke meanwhile', async () => {
    const t = shopGround(SHOP);
    t.lies.fill = (line) => async (...asked) => {
      const done = await line.fill(...asked);
      await line.close();
      return done;
    };
    expect((await refused(t)).why).toBe('closed');
    t.lies = {};
    expect(fs.readdirSync(t.work()).filter((name) => name.endsWith('.part'))).toHaveLength(1);
    await t.begin();
    expect(fs.readdirSync(t.work()).sort()).toEqual(['from-you', 'results', 'shop']);
  });

  it('is deleted before the next answer when no command could be started meanwhile', async () => {
    const t = shopGround(SHOP);
    t.lies.run = () => async () => Promise.reject(new Refused('full'));
    expect(await refused(t)).toEqual({ why: 'project', message: NOT_IN });
    expect(t.rows.get(t.threadId)?.leaves).toHaveLength(1);
    t.lies = {};
    await t.begin();
    expect(fs.readdirSync(t.work()).sort()).toEqual(['from-you', 'results', 'shop']);
  });

  it('says so when the workspace is full', async () => {
    const t = shopGround(SHOP);
    t.lies.fill = () => async (_base, files) => files.map(({ path: name }) => ({ path: name, why: 'full' as const }));
    expect(await refused(t)).toEqual({ why: 'project', message: 'The workspace is full, so “shop” did not go in. Nothing was asked.' });
  });

  it('goes without a history when Git does not work', async () => {
    const t = shopGround(SHOP);
    t.lies.run = (line) => (job, command, o) => line.run(job, command.includes('git init') ? `${command.split(' && ').slice(0, 2).join(' && ')} && exit 1` : command, o);
    expect((await t.begin()).begun?.here.files).toBe(2);
    expect(fs.existsSync(t.inside('.git'))).toBe(false);
  });

  it('says so when there is too much of it now', async () => {
    const t = shopGround(SHOP);
    write(t.mac, Object.fromEntries(Array.from({ length: CHANGE_LIMITS.copyFiles - 1 }, (_, i) => [`many/${i % 200}/${i}.ts`, 'x'])));
    expect(await refused(t)).toEqual({ why: 'project', message: '“shop” did not go in. It has more than 20,000 files now. Nothing was asked.' });
    expect(fs.readdirSync(t.work()).sort()).toEqual(['from-you', 'results']);
    expect(t.rows.base(t.threadId).size).toBe(0);
    // More time than others get for tidying up.
    fs.rmSync(path.join(t.mac, 'many'), { recursive: true });
  }, 120_000);

  it('says so when the folder is gone, or was taken off the list', async () => {
    const t = shopGround(SHOP);
    const gone = { why: 'project', message: '“shop” was not found on your Mac, so it did not go in. Nothing was asked.' };
    fs.renameSync(t.mac, `${t.mac}-away`);
    expect(await refused(t)).toEqual(gone);
    fs.renameSync(`${t.mac}-away`, t.mac);
    t.repo.deleteProject(t.shop.id);
    expect(await refused(t)).toEqual(gone);
  });
});

it('says after a file was written only what its name says, and not that such a file stayed on the Mac', async () => {
  const t = shopGround({ ...SHOP, 'keyed.js': `const key = '${KEY}';\n`, 'large.txt': 'x'.repeat(2_100_000), 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]) });
  const { begun, answer } = await t.begin();
  const why = (name: string) => begun!.told.staysThere(`shop/${name}`);
  expect(['keyed.js', 'KEYED.js', 'large.txt', 'logo.png'].map(why)).toEqual([null, null, null, null]);
  expect([why('.env'), why('.github/a.yml'), why('node_modules/a.js'), why('SRC/cart.ts')]).toEqual(['secret_name', 'protected', 'tool_folder', 'same_name']);
  // The owner hears of it.
  await t.step(answer);
  write(t.inside(), { 'keyed.js': 'mine\n' });
  await t.end(answer);
  expect(t.project.of(t.threadId)?.look?.stays).toEqual([{ path: 'keyed.js', why: 'secret_text', isNew: true }]);
});

describe('its folder there', () => {
  it('never takes the place of something', async () => {
    const t = shopGround(SHOP);
    await t.machine();
    write(t.work(), { 'shop/mine.txt': 'by an AI' });
    const { begun } = await t.begin();
    expect(begun?.told.inside).toBe('shop-2');
    expect(t.project.of(t.threadId)?.inside).toBe('shop-2');
    expect(read(t.work('shop'))).toEqual({ 'mine.txt': 'by an AI' });
  });

  it('has a name that every program can use', () => {
    const names = { 'My Café (2)': 'My-Cafe-2', '..hidden': 'hidden', 'ショップ': 'project', '-rf': 'rf', "a'b": 'a-b', shop: 'shop', '../..': 'project' };
    for (const [name, inside] of Object.entries(names)) expect(insideName(name, 1)).toBe(inside);
    expect(insideName('x'.repeat(100), 12)).toBe(`${'x'.repeat(37)}-12`);
    for (const name of [...Object.values(names), '.shop.0a1b2c.part']) expect(isLeaf(name)).toBe(true);
    for (const name of ['from-you', 'results', 'Results', '..', '.', '', '../x', 'a/b', "a'b", '-rf', 'a b']) expect(isLeaf(name)).toBe(false);
  });

  it('knows pictures, fonts and sounds by their names', () => {
    for (const name of ['a.png', 'b/c.JPG', 'x.woff2', 'y.m4a']) expect(isMediaName(name)).toBe(true);
    for (const name of ['png', '.png', 'a.svg', 'a.pdf', 'a.png/b', 'a.constructor']) expect(isMediaName(name)).toBe(false);
  });
});

describe('before the yes', () => {
  it('says what would go in, and sends nothing', async () => {
    const t = shopGround({ ...SHOP, '.env': MARK, 'logo.png': PNG, 'node_modules/x.js': 'x' }, { isChosen: false });
    t.allow('grok', { files: false });
    const offer = await t.project.offer({ threadId: t.threadId, project: t.shop.id, signal: new AbortController().signal });
    expect(offer).toEqual({
      project: t.shop.id, name: 'shop', files: 2, bytes: 9, media: { files: 1, bytes: PNG.length }, without: ['grok', 'antigravity'],
      leftOut: { files: [{ path: '.env', why: 'secret_name' }, { path: 'node_modules', why: 'tool_folder' }], counts: { secret_name: 1, tool_folder: 1 } },
    });
    expect(t.project.of(t.threadId)).toBeNull();
    expect(t.place.asked).toEqual([]);
  });

  it('names what the Finder does not show, and keeps the logins of editors out', async () => {
    const hidden = { '.github/workflows/test.yml': 'on: push\n', '.gitignore': 'x\n', '.vscode/settings.json': '{}\n' };
    const logins = { '.vscode/sftp.json': MARK, 'site/sftp-config.json': MARK, '.ftpconfig': MARK, '.ftppass': MARK, '.remote-sync.json': MARK };
    const t = shopGround({ ...SHOP, ...hidden, ...logins }, { isChosen: false });
    const offer = await t.project.offer({ threadId: t.threadId, project: t.shop.id, signal: new AbortController().signal });
    expect(offer).toMatchObject({ files: 5, dotted: { files: 3, some: Object.keys(hidden) }, leftOut: { counts: { secret_name: 5 } } });
    write(t.mac, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`.many/${i}.txt`, 'x\n'])));
    const many = (await t.project.offer({ threadId: t.threadId, project: t.shop.id, signal: new AbortController().signal })).dotted!;
    expect([many.files, many.some.length]).toEqual([43, 30]);
  });

  it('says why nothing can go in', async () => {
    const t = shopGround({ '.env': MARK }, { isChosen: false });
    const offer = () => t.project.offer({ threadId: null, project: t.shop.id, signal: new AbortController().signal });
    expect(await offer()).toMatchObject({ no: 'nothing', files: 0 });
    fs.writeFileSync(path.join(t.mac, 'large.txt'), 'x');
    fs.rmSync(t.mac, { recursive: true });
    await expect(offer()).rejects.toThrow();
  });

  it('refuses a folder that is not on the list, and suggestions where the folder is closed for changes', async () => {
    const t = shopGround(SHOP, { isChosen: false });
    const choose = (project: string, suggests: boolean) => t.project.choose(t.threadId, { project, media: false, suggests });
    await expect(choose('elsewhere', false)).rejects.toThrow('not registered');
    t.repo.setProjectChanges(t.shop.id, false);
    await expect(choose(t.shop.id, true)).rejects.toThrow('closed for changes');
    expect(t.rows.get(t.threadId)).toBeNull();
    await choose(t.shop.id, false);
    // It is only read, so it goes in all the same.
    expect((await t.begin()).begun?.told).toMatchObject({ files: 2, suggests: false });
    await expect(t.project.change(t.threadId, { suggests: true })).rejects.toThrow('closed for changes');
  });

  it('refuses while changes to another folder wait', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'new.ts': 'new\n' }));
    const blog = t.addProject('blog', { 'post.md': 'Hello\n' });
    await expect(t.project.choose(t.threadId, { project: blog.id, media: false, suggests: false })).rejects.toMatchObject({ code: 'CHANGES_WAITING' });
  });
});

describe('a workspace that is lost', () => {
  it('ends the answer before anything is asked, and goes in again after a tap', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    await t.lose();
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'lost' });
    expect(await refused(t)).toEqual({ why: 'project', message: 'The workspace is new, so “shop” is not in it any more. Nothing was asked.' });
    expect((await t.begin('claude', { withoutProject: true })).begun).toBeNull();
    expect(holds(t.config.paths.machinesDir, 'cart.ts')).toBe(false);
    await t.project.change(t.threadId, { putAgain: true });
    expect((await t.begin()).begun?.here.files).toBe(2);
  });

  it('is asked without it before it goes in', async () => {
    const t = shopGround(SHOP);
    expect((await t.begin('claude', { withoutProject: true })).begun).toBeNull();
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted' });
  });
});

describe('taken out', () => {
  it('is deleted there before the next answer, with everything kept to compare it', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    await t.project.takeOut(t.threadId);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'out', isUnseen: false, keptBytes: 0 });
    expect(fs.readdirSync(t.basesDir)).toEqual([]);
    expect((await t.begin()).begun).toBeNull();
    expect(holds(t.config.paths.machinesDir, 'cart.ts')).toBe(false);
  });

  it('goes with a folder that was taken off the list on the Mac', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    t.repo.deleteProject(t.shop.id);
    // The owner reads it once, and no AI is told of it.
    const words = '“shop” is not on the list on your Mac any more, so its copy was taken out of the workspace.';
    expect((await t.begin()).begun).toEqual({ here: { name: 'shop', files: 0, notes: [words] }, told: null });
    expect(holds(t.config.paths.machinesDir, 'cart.ts')).toBe(false);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'out' });
    expect((await t.begin()).begun).toBeNull();
  });

  it('makes room for another one', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    const blog = t.addProject('blog', { 'post.md': 'Hello\n' });
    await t.project.choose(t.threadId, { project: blog.id, media: false, suggests: false });
    const { begun } = await t.begin();
    expect(begun?.here).toMatchObject({ name: 'blog', files: 1 });
    expect(fs.readdirSync(t.work()).sort()).toEqual(['blog', 'from-you', 'results']);
  });

  it('keeps those out who may not read files, as long as the workspace is there in which it was', async () => {
    const t = shopGround(SHOP);
    t.allow('grok', { files: false });
    const may = () => (['claude', 'grok'] as const).filter((agent) => t.project.mayWorkThere(t.threadId, agent));
    expect(may()).toEqual(['claude']);
    await t.begin();
    expect(may()).toEqual(['claude']);
    await t.project.takeOut(t.threadId);
    expect(may()).toEqual(['claude']);
    await t.lose();
    t.project.fresh(t.threadId);
    expect(may()).toEqual(['claude', 'grok']);
    expect(t.project.of(t.threadId)).toBeNull();
  });
});
