import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WalkEntry } from '../src/server/machines/project/types.js';
import { Refused } from '../src/server/machines/line.js';
import { CHANGE_LIMITS } from '../src/shared/changes.js';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import { read, shopGround, write, type Files, type ShopGround } from './project-ground.js';

const SHOP: Files = { 'src/cart.ts': 'one\n', 'src/price.ts': 'cheap\n', 'old.ts': 'old\n', 'README.md': 'Shop\n' };
const KEY = ['sk', 'ant', 'api03', 'Zq8'.repeat(30)].join('-');
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const some = (n: number, name = (i: number): string => `f${i}.ts`): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [name(i), `${i}\n`]));
const stays = (t: ShopGround) => Object.fromEntries((t.project.of(t.threadId)?.look?.stays ?? []).map(({ path: name, why }) => [name, why]));

/** The workspace gives another list of its files than the true one. */
const list = (t: ShopGround, change: (entries: WalkEntry[]) => WalkEntry[]): void => {
  t.lies.walk = (line) => async (...asked) => {
    const walk = await line.walk(...asked);
    return { ...walk, entries: change(walk.entries) };
  };
};

describe('what an answer has changed', () => {
  it('comes onto the card, with who made it', async () => {
    const t = shopGround(SHOP);
    const result = await t.answer((folder) => {
      write(folder, { 'src/cart.ts': 'two\n', 'src/new.ts': 'new\n' });
      fs.rmSync(path.join(folder, 'old.ts'));
    }, { agent: 'grok' });
    expect(result).toMatchObject({ changed: ['old.ts', 'src/cart.ts', 'src/new.ts'], failed: [], problem: null });
    expect(t.card()!.files.map(({ path: name, kind, by }) => [name, kind, by.map(({ agent }) => agent)])).toEqual([
      ['old.ts', 'deleted', ['grok']], ['src/cart.ts', 'changed', ['grok']], ['src/new.ts', 'new', ['grok']],
    ]);
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: false });
    expect(t.project.of(t.threadId)).not.toHaveProperty('look');
    expect(read(t.mac)).toEqual(SHOP);
  });

  it('is not looked for when the answer did nothing there', async () => {
    const t = shopGround(SHOP);
    const { answer } = await t.begin();
    t.lies.walk = () => async () => Promise.reject(new Error('Nobody asked for this.'));
    expect(await t.end(answer, false)).toBeNull();
  });

  it('goes from the card when it is as before again', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n' }));
    await t.answer((folder) => {
      write(folder, { 'src/cart.ts': 'one\n' });
      fs.rmSync(path.join(folder, 'new.ts'));
    });
    expect(t.names()).toEqual([]);
  });

  it('is found after a stopped answer by the next one, before it begins', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }), { agent: 'grok', isStopped: true });
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: true });
    const { begun } = await t.begin('claude');
    expect(t.names()).toEqual(['src/cart.ts']);
    expect(t.file('src/cart.ts')!.by.map(({ agent }) => agent)).toEqual(['grok']);
    expect(begun?.told.waiting).toEqual({ inBase: ['src/cart.ts'], others: 0 });
  });

  it('has the names of all who can have made it, when nobody has looked in between', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }), { agent: 'grok', isStopped: true });
    // The look before the next answer does not work.
    t.lies.walk = () => async () => Promise.reject(new Refused('failed'));
    const { answer } = await t.begin('claude');
    await t.step(answer);
    write(t.inside(), { 'src/price.ts': 'dear\n' });
    t.lies = {};
    await t.end(answer);
    expect(t.card()!.files.map(({ path: name, by }) => [name, by.map(({ agent }) => agent).sort()])).toEqual([
      ['src/cart.ts', ['claude', 'grok']], ['src/price.ts', ['claude', 'grok']],
    ]);
  });

  it('begins although the look before it failed, and keeps in mind that nobody has looked', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }), { isStopped: true });
    t.lies.walk = () => async () => Promise.reject(new Refused('failed'));
    expect((await t.begin()).begun).not.toBeNull();
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: true });
    t.lies = {};
    expect(await t.find()).toEqual({ isNew: true });
    expect(t.names()).toEqual(['src/cart.ts']);
    expect(await t.find()).toEqual({ isNew: false });
  });

  it('stays there with its reason when it cannot come back', async () => {
    const t = shopGround({ ...SHOP, 'data.txt': 'x' });
    const result = await t.answer((folder) => {
      write(folder, {
        '.github/workflows/ci.yml': 'on: push\n', '.env': 'A=1\n', 'logo.png': 'a picture', 'data.bin': Buffer.from([0, 1, 2]),
        'src/config.ts': `const key = '${KEY}';\n`, 'large.txt': 'x'.repeat(CHANGE_LIMITS.fileBytes + 1), 'README.MD.txt': 'fine\n',
        'node_modules/x/index.js': 'x', 'names.md': `Look into ${folder}/src\n`,
      });
      fs.rmSync(path.join(folder, 'data.txt'));
      fs.symlinkSync('/etc/passwd', path.join(folder, 'data.txt'));
      fs.symlinkSync('/etc', path.join(folder, 'elsewhere'));
    });
    expect(result?.changed).toEqual(['README.MD.txt']);
    expect(stays(t)).toEqual({
      '.github/workflows/ci.yml': 'protected', '.env': 'secret_name', 'logo.png': 'not_text', 'data.bin': 'not_text', 'src/config.ts': 'secret_text',
      'large.txt': 'too_big', 'data.txt': 'link', elsewhere: 'link', 'names.md': 'names_copy',
    });
    // Nothing of it is fetched a second time as long as it is the same.
    const fetched: string[] = [];
    t.lies.pieces = (line) => (name, o) => {
      fetched.push(path.basename(name));
      return line.pieces(name, o);
    };
    await t.answer((folder) => write(folder, { 'README.MD.txt': 'finer\n' }));
    expect(fetched.filter((name) => name !== 'ai-collab-ignored').sort()).toEqual(['README.MD.txt']);
    expect(stays(t)).toMatchObject({ 'src/config.ts': 'secret_text', 'data.bin': 'not_text', 'names.md': 'names_copy' });
  });

  it('counts new files that Git ignores there, and does not suggest them', async () => {
    const t = shopGround({ ...SHOP, '.gitignore': '*.log\ntmp/\n', 'kept.log': 'one\n' });
    await t.answer((folder) => write(folder, { 'a.log': 'x', 'tmp/a.txt': 'x', 'tmp/below/b.txt': 'x', 'new.ts': 'new\n', 'kept.log': 'two\n' }));
    expect(t.names()).toEqual(['kept.log', 'new.ts']);
    expect(t.project.of(t.threadId)?.look).toMatchObject({ ignored: 3, stays: [] });
  });

  it('is one file when it is only written another way', async () => {
    const t = shopGround({ ...SHOP, 'Menü.md': 'one\n' });
    await t.answer((folder) => {
      fs.rmSync(path.join(folder, 'Menü.md'));
      write(folder, { ['Menü.md'.normalize('NFD')]: 'two\n' });
    });
    expect(t.card()!.files.map(({ path: name, kind }) => [name, kind])).toEqual([['Menü.md', 'changed']]);
  });

  it('is not suggested when most of the project is gone there', async () => {
    const t = shopGround({ ...SHOP, ...some(30) });
    await t.answer((folder) => {
      for (let i = 0; i < 30; i += 1) fs.rmSync(path.join(folder, `f${i}.ts`));
    });
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look).toMatchObject({ isMostGone: true });
    await t.project.change(t.threadId, { putAgain: true });
    expect((await t.begin()).begun?.here.files).toBe(34);
    expect(t.project.of(t.threadId)).not.toHaveProperty('look');
  });

  it.each(['moved away', 'a link'])('is not suggested when the folder of the project is %s', async (how) => {
    const t = shopGround(SHOP);
    await t.answer((folder) => {
      fs.renameSync(folder, `${folder}-moved`);
      if (how === 'a link') fs.symlinkSync(`${folder}-moved`, folder);
    });
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look).toMatchObject({ isMostGone: true });
  });
});

describe('who may suggest', () => {
  it('holds back what was made while suggesting was off, until that is switched on', async () => {
    const t = shopGround(SHOP, { suggests: false });
    const { answer, begun } = await t.begin();
    expect(begun?.told.suggests).toBe(false);
    await t.end(answer, false);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n' }));
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: false, look: { held: [{ agent: 'claude', files: 2, why: 'off' }] } });
    await t.project.change(t.threadId, { suggests: true });
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: true });
    expect(await t.find()).toEqual({ isNew: true });
    expect(t.names()).toEqual(['new.ts', 'src/cart.ts']);
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: false });
  });

  it('holds back what an AI has made that may not suggest, also when another one goes on with it', async () => {
    const t = shopGround(SHOP);
    t.allow('grok', { changes: false });
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }), { agent: 'grok' });
    expect(t.project.of(t.threadId)?.look?.held).toEqual([{ agent: 'grok', files: 1, why: 'agent' }]);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n', 'src/price.ts': 'dear\n' }), { agent: 'claude' });
    expect(t.names()).toEqual(['src/price.ts']);
    expect(t.project.of(t.threadId)?.look?.held).toEqual([{ agent: 'grok', files: 1, why: 'agent' }]);
    t.allow('grok', { changes: true });
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: true });
    await t.find();
    expect(t.file('src/cart.ts')!.by.map(({ agent }) => agent).sort()).toEqual(['claude', 'grok']);
  });

  it('leaves on the card what was there when an AI goes on with it that may not suggest', async () => {
    const t = shopGround(SHOP);
    t.allow('grok', { changes: false });
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }), { agent: 'claude' });
    const { digest } = t.file('src/cart.ts')!;
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n' }), { agent: 'grok' });
    expect(t.file('src/cart.ts')).toMatchObject({ digest, by: [{ agent: 'claude' }] });
    expect(t.project.of(t.threadId)?.look?.held).toEqual([{ agent: 'grok', files: 1, why: 'agent' }]);
  });

  it('suggests what was held back as soon as it may, also when an older change was left out on the card', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    t.changes.look(t.card()!.id, { path: 'src/cart.ts', digest: t.file('src/cart.ts')!.digest, keep: false });
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'one\n' }));
    const old = t.file('src/cart.ts');
    await t.project.change(t.threadId, { suggests: false });
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n' }));
    expect(t.file('src/cart.ts')).toEqual(old);
    await t.project.change(t.threadId, { suggests: true });
    expect(await t.find()).toEqual({ isNew: true });
    expect(t.file('src/cart.ts')).toMatchObject({ leftOut: false, state: 'ok' });
    expect(t.file('src/cart.ts')!.digest).not.toBe(old!.digest);
    expect(t.project.of(t.threadId)).not.toHaveProperty('look');
  });

  it('suggests what was held back as soon as it may, also when the version on the card was applied', async () => {
    const t = shopGround(SHOP);
    for (const text of ['two\n', 'three\n']) await t.answer((folder) => write(folder, { 'src/cart.ts': text }));
    await t.project.change(t.threadId, { suggests: false });
    // It was on the card once, but nobody has seen that it is there again.
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    expect(t.project.of(t.threadId)?.look?.held).toEqual([{ agent: 'claude', files: 1, why: 'off' }]);
    await t.apply();
    expect(t.project.of(t.threadId)?.look).toMatchObject({ notTaken: 0 });
    await t.project.change(t.threadId, { suggests: true });
    await t.find();
    expect([read(t.mac)['src/cart.ts'], t.file('src/cart.ts')]).toMatchObject(['three\n', { state: 'ok', added: 1, removed: 1 }]);
  });

  it('holds back everything as long as the folder is closed for changes', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    t.repo.setProjectChanges(t.shop.id, false);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look?.held).toEqual([{ agent: 'claude', files: 1, why: 'closed' }]);
  });

  it('asks again right before anything is saved', async () => {
    const t = shopGround(SHOP);
    t.lies.pieces = (line) => (name, o) => {
      t.allow('claude', { changes: false });
      return line.pieces(name, o);
    };
    const result = await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    expect(result).toMatchObject({ changed: [], problem: 'not_allowed' });
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look?.held).toEqual([{ agent: 'claude', files: 1, why: 'agent' }]);
  });
});

it('puts nothing onto the card, and keeps nothing, when it is taken out while somebody looks', async () => {
  const t = shopGround(SHOP);
  t.lies.walk = (line) => async (...asked) => {
    if (t.project.of(t.threadId)?.state === 'in') await t.project.takeOut(t.threadId);
    return line.walk(...asked);
  };
  await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n' }));
  expect(t.names()).toEqual([]);
  expect(t.project.of(t.threadId)).toMatchObject({ state: 'out', isUnseen: false });
  expect(fs.readdirSync(t.basesDir)).toEqual([]);
});

describe('a workspace that lies', () => {
  it('gets nothing onto the card for files that it invents', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    list(t, (entries) => [...entries, { path: 'zz.ts', kind: 'file', bytes: 5, mayRun: false, digest: digest('zz'), changedAt: 1 }]);
    const result = await t.answer(() => {});
    expect(result).toMatchObject({ changed: [] });
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: true });
  });

  it('gets no deletion for files that it only does not name', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    list(t, (entries) => entries.filter(({ path: name }) => name !== 'old.ts'));
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    list(t, () => []);
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
  });

  it('gets no change for a digest that is not true', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    list(t, (entries) => entries.map((entry) => (entry.path === 'src/cart.ts' ? { ...entry, digest: digest('other') } : entry)));
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    expect(t.rows.versions(t.threadId)).toEqual([]);
  });

  it('gets the text onto the card that was fetched, with the digest of that', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    list(t, (entries) => entries.map((entry) => (entry.path === 'src/cart.ts' ? { ...entry, digest: digest('said') } : entry)));
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'fetched\n' }));
    expect(t.names()).toEqual(['src/cart.ts']);
    const versions = t.rows.versions(t.threadId).map((version) => version.digest);
    expect(versions).toEqual([digest('fetched\n')]);
  });

  it('gets no suggestion for a version that the owner did not want, whatever it calls it', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    t.changes.discard(t.card()!.id);
    list(t, (entries) => entries.map((entry) => (entry.path === 'src/cart.ts' ? { ...entry, digest: digest('three') } : entry)));
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
  });

  it('hides only its own work when it says that nothing has changed', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    const before = new Map<string, WalkEntry>();
    list(t, (entries) => entries.map((entry) => (before.set(entry.path, entry), entry)));
    await t.answer(() => {});
    list(t, (entries) => entries.map((entry) => before.get(entry.path) ?? entry));
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    expect(t.names()).toEqual([]);
    t.lies = {};
    await t.answer(() => {});
    expect(t.names()).toEqual(['src/cart.ts']);
  });
});

describe('what the owner did not take', () => {
  it('does not come by itself, and comes again after a tap', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n' }), { agent: 'grok' });
    t.changes.discard(t.card()!.id);
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look).toMatchObject({ notTaken: 2 });
    expect((await t.begin()).begun?.told.notTaken).toEqual({ inBase: ['src/cart.ts'], others: 1 });
    await t.project.change(t.threadId, { again: true });
    expect(await t.find()).toEqual({ isNew: true });
    expect(t.names()).toEqual(['new.ts', 'src/cart.ts']);
    expect(t.file('new.ts')!.by.map(({ agent }) => agent)).toEqual(['grok']);
  });

  it('comes again after it was applied and undone, only after a tap', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    const set = await t.apply();
    expect(read(t.mac)['src/cart.ts']).toBe('two\n');
    // Both sides have it now.
    expect((await t.begin()).begun).toMatchObject({ here: { notes: [] }, told: { applied: { inBase: ['src/cart.ts'], others: 0 }, onMac: { others: 0, inBase: [] } } });
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
    await t.changes.undo(set.id);
    expect(read(t.mac)['src/cart.ts']).toBe('one\n');
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look).toMatchObject({ notTaken: 1 });
    await t.project.change(t.threadId, { again: true });
    await t.find();
    expect(t.names()).toEqual(['src/cart.ts']);
  });

  it('does not come by itself either when the one before it was undone on the Mac', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    const { id } = await t.apply();
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n' }));
    await t.changes.undo(id);
    t.changes.discard(t.card()!.id);
    await t.answer(() => {});
    expect([t.names(), t.project.of(t.threadId)?.look]).toMatchObject([[], { notTaken: 1 }]);
  });

  it('is only what was on the card: what a look found that was stopped is suggested by the next one', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n' }), { isStopped: true });
    const stop = new AbortController();
    t.tried = () => {
      stop.abort();
      return null;
    };
    await expect(t.project.lookNow({ threadId: t.threadId, ...(await t.machine()), signal: stop.signal })).rejects.toThrow();
    t.tried = () => null;
    await t.apply();
    await t.answer(() => {});
    expect([read(t.mac)['src/cart.ts'], t.file('src/cart.ts')]).toMatchObject(['two\n', { state: 'ok', added: 1, removed: 1 }]);
  });

  it('can still be wanted when it was only left out, and an AI writes the same as the owner', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    const { digest } = t.file('src/cart.ts')!;
    t.changes.look(t.card()!.id, { path: 'src/cart.ts', digest, keep: false });
    write(t.mac, { 'src/cart.ts': 'by the owner\n' });
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'by the owner\n' }));
    expect(t.file('src/cart.ts')).toMatchObject({ leftOut: true });
  });

  it('comes by itself when it is another version', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    t.changes.discard(t.card()!.id);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n' }));
    expect(t.names()).toEqual(['src/cart.ts']);
    expect(t.project.of(t.threadId)).not.toHaveProperty('look');
  });
});

describe('a file that both sides do not have any more', () => {
  /** An AI made it, and the owner applied that. */
  const made = async () => {
    const t = shopGround(SHOP);
    await t.answer((shop) => write(shop, { 'new.ts': 'new\n' }));
    await t.apply();
    return t;
  };

  it('is suggested when it is made once more after its deletion was applied, and stays there', async () => {
    const t = await made();
    await t.answer((shop) => fs.rmSync(path.join(shop, 'new.ts')));
    await t.apply();
    await t.answer((shop) => write(shop, { 'new.ts': 'new\n' }));
    expect(t.names()).toEqual(['new.ts']);
    write(t.mac, { 'README.md': 'By the owner\n' });
    await t.project.change(t.threadId, { bring: true, over: [] });
    await t.answer(() => {});
    expect(read(t.inside())).toMatchObject({ 'new.ts': 'new\n', 'README.md': 'By the owner\n' });
  });

  it('is suggested when it is made once more after the owner deleted it', async () => {
    const t = await made();
    fs.rmSync(path.join(t.mac, 'new.ts'));
    await t.project.change(t.threadId, { bring: true, over: [] });
    await t.answer(() => {});
    expect(read(t.inside())).toEqual(SHOP);
    await t.answer((shop) => write(shop, { 'new.ts': 'new\n' }));
    expect(t.names()).toEqual(['new.ts']);
  });
});

describe('a no', () => {
  it('counts for what was applied before the project was put in once more', async () => {
    const t = shopGround(SHOP);
    await t.answer((shop) => write(shop, { 'new.ts': 'by grok\n' }), { agent: 'grok' });
    const { id } = await t.apply();
    await t.project.takeOut(t.threadId);
    await t.project.choose(t.threadId, { project: t.shop.id, media: false, suggests: true });
    await t.answer(() => {});
    await t.changes.undo(id);
    await t.answer(() => {});
    expect(read(t.inside())['new.ts']).toBe('by grok\n');
    expect(t.names()).toEqual([]);
    // And it comes under the name of the one who made it when the owner wants it after all.
    await t.project.change(t.threadId, { again: true });
    await t.find();
    expect(t.file('new.ts')?.by.map(({ agent }) => agent)).toEqual(['grok']);
  });

  it('counts when it is said while the app fetches what the next answer has written', async () => {
    const t = shopGround(SHOP);
    await t.answer((shop) => write(shop, { 'src/cart.ts': 'two\n' }));
    let isSaid = false;
    t.lies.pieces = (real) => (...given) => {
      if (!isSaid && given[0]!.endsWith('.ts')) {
        isSaid = true;
        t.changes.discard(t.card()!.id);
      }
      return real.pieces(...given);
    };
    await t.answer((shop) => write(shop, { 'src/price.ts': 'dear\n' }));
    expect(isSaid).toBe(true);
    expect(t.names()).toEqual(['src/price.ts']);
  });
});

describe('more than one look can hold', () => {
  it('lets the owner choose a part, and goes on with the rest', async () => {
    const t = shopGround(SHOP);
    const result = await t.answer((folder) => write(folder, {
      ...some(200, (i) => `src/f${i}.ts`), ...some(99, (i) => `tests/f${i}.ts`), 'a.ts': 'a\n', 'b.ts': 'b\n',
    }), { agent: 'grok' });
    expect(result).toMatchObject({ changed: [] });
    expect(t.names()).toEqual([]);
    const here = t.project.of(t.threadId);
    expect(here?.look?.tooMany).toEqual({ files: 301, groups: [{ folder: 'src', files: 200 }, { folder: 'tests', files: 99 }, { folder: '', files: 2 }] });
    expect(here?.isUnseen).toBe(false);

    await t.project.change(t.threadId, { part: ['tests', ''] });
    expect(await t.find()).toEqual({ isNew: true });
    expect(t.names()).toHaveLength(101);
    expect(t.project.of(t.threadId)?.look?.tooMany).toEqual({ files: 301, groups: [{ folder: 'src', files: 200 }] });
    await t.apply();
    await t.answer(() => {}, { agent: 'claude' });
    expect(t.names()).toHaveLength(200);
    expect(t.project.of(t.threadId)).not.toHaveProperty('look');
    // They were looked at before the second answer began.
    expect(t.file('src/f1.ts')!.by.map(({ agent }) => agent)).toEqual(['grok']);
  }, 60_000);

  it('says when a part does not fit beside what waits on the card, and the others stay to choose from', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { ...some(151, (i) => `a/f${i}.ts`), ...some(150, (i) => `b/f${i}.ts`), ...some(149, (i) => `c/f${i}.ts`) }));
    await t.project.change(t.threadId, { part: ['a'] });
    await t.find();
    expect(t.names()).toHaveLength(151);
    const groups = [{ folder: 'b', files: 150 }, { folder: 'c', files: 149 }];
    expect(t.project.of(t.threadId)?.look?.tooMany).toEqual({ files: 450, groups });
    await t.project.change(t.threadId, { part: ['b'] });
    await t.find();
    expect(t.names()).toHaveLength(151);
    expect(t.project.of(t.threadId)?.look?.tooMany).toEqual({ files: 450, groups, waiting: 151 });

    // The one that fits comes, and once the owner has decided the other does as well.
    await t.project.change(t.threadId, { part: ['c'] });
    await t.find();
    expect(t.names()).toHaveLength(300);
    expect(t.project.of(t.threadId)?.look?.tooMany).toEqual({ files: 450, groups: [groups[0]] });
    await t.project.change(t.threadId, { part: ['b'] });
    await t.find();
    expect(t.project.of(t.threadId)?.look?.tooMany).toMatchObject({ waiting: 300 });
    await t.apply();
    expect(t.project.of(t.threadId)?.look?.tooMany).toEqual({ files: 450, groups: [groups[0]] });
    await t.find();
    expect(t.names()).toHaveLength(150);
    expect(t.project.of(t.threadId)).not.toHaveProperty('look');
  }, 120_000);

  it('never tells more names than are read, however long they are', async () => {
    const t = shopGround(SHOP);
    // A Mac takes at most 1,024 characters, and the pretend workspace is a folder on it.
    const long = Array.from({ length: process.platform === 'darwin' ? 3 : 12 }, (_, i) => `${'n'.repeat(200)}${i}`).join('/');
    await t.answer((folder) => write(folder, {
      ...some(150, (i) => `${long}/${i}.bin`), ...Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`${long}/${i}.bin`, Buffer.from([0, i])])),
    }));
    const { stays: listed, moreStay } = t.project.of(t.threadId)!.look!;
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.length + moreStay).toBe(150);
    expect(JSON.stringify(t.project.of(t.threadId)).length).toBeLessThan(40_000);

    // Every folder is a part of its own.
    await t.answer((folder) => write(folder, some(400, (i) => `${'p'.repeat(200)}${i}/a.ts`)));
    const { groups, moreGroups } = t.project.of(t.threadId)!.look!.tooMany!;
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.length + moreGroups!).toBe(400);
    expect(JSON.stringify(t.project.of(t.threadId)).length).toBeLessThan(80_000);
  }, 120_000);

  it('takes 300 at once', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, some(300, (i) => `src/f${i}.ts`)));
    expect(t.names()).toHaveLength(300);
  }, 60_000);

  it('goes by the size of the texts as well', async () => {
    const t = shopGround(SHOP);
    const large = 'x'.repeat(1_900_000);
    await t.answer((folder) => write(folder, { 'src/a.txt': large, 'src/b.txt': large, 'docs/c.txt': large }));
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look?.tooMany).toEqual({ files: 3, groups: [{ folder: 'src', files: 2 }, { folder: 'docs', files: 1 }] });
  });

  it('looks into the chosen folder when there are more names than it looks at', async () => {
    const t = shopGround({ ...SHOP, 'zoo/a.ts': 'a\n', 'zoo/b.ts': 'b\n' });
    await t.begin();
    const flood = (i: number): WalkEntry => ({ path: `data/${String(i).padStart(7, '0')}`, kind: 'file', bytes: 1, mayRun: false, digest: digest('x'), changedAt: 1 });
    t.lies.walk = (line) => async (base, o) => {
      const at = o.after === undefined ? 0 : Number(o.after.slice(5)) + 1;
      if (!base.endsWith('/shop')) return line.walk(base, o);
      return { entries: Array.from({ length: MACHINE_LIMITS.listed }, (_, i) => flood(at + i)), isAll: false, now: t.clock.now() };
    };
    await t.answer((folder) => {
      write(folder, { 'zoo/a.ts': 'changed\n', 'data/0000000': 'x' });
      fs.rmSync(path.join(folder, 'zoo/b.ts'));
      // Not looked at, so nobody may say that it is gone.
      fs.rmSync(path.join(folder, 'old.ts'));
    });
    expect(t.names()).toEqual([]);
    const { tooMany } = t.project.of(t.threadId)!.look!;
    expect(tooMany!.files).toBe(MACHINE_LIMITS.walkedNames);
    expect(tooMany!.groups).toContainEqual({ folder: 'zoo', files: 0 });
    await t.project.change(t.threadId, { part: ['../from-you', 'zoo/../..', '/etc'] });
    expect(t.rows.get(t.threadId)?.part).toBeNull();
    await t.project.change(t.threadId, { part: ['zoo'] });
    await t.find();
    expect(t.names()).toEqual(['zoo/a.ts', 'zoo/b.ts']);
  }, 60_000);
});

it('finds out what was tried by the time of the youngest file, and tells how many are not on the card', async () => {
  const t = shopGround(SHOP);
  type Asked = Parameters<typeof t.tried>[1];
  const asked: Asked[] = [];
  const tried = { command: 'npm test', end: 'well' as const, code: null, at: t.clock.now(), isAfter: true, others: 1 };
  t.tried = (_, o) => (asked.push(o), tried);
  // Later than now, because an older time than that of the change itself does not count.
  const at = Math.floor(Date.now() / 1_000) + 500;
  await t.answer((folder) => {
    write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n', 'data.bin': Buffer.from([0, 1]) });
    fs.utimesSync(path.join(folder, 'src/cart.ts'), at, at);
    fs.utimesSync(path.join(folder, 'new.ts'), at - 100, at - 100);
  });
  expect(t.card()!.workspace).toEqual({ tried });
  expect(asked[0]).toMatchObject({ hasDeleted: false, others: 1 });
  // The clock of the app is another one than that of the workspace.
  const behind = t.clock.now() - Date.now();
  expect(Math.abs(asked[0]!.changedAt! - behind - at * 1_000)).toBeLessThan(60_000);
  await t.answer((folder) => fs.rmSync(path.join(folder, 'old.ts')));
  expect(asked[1]).toMatchObject({ hasDeleted: true, others: 1 });
});

it('lets Git in the workspace do what it wants, and looks only at files', async () => {
  const t = shopGround(SHOP);
  await t.answer((folder) => {
    write(folder, { 'src/cart.ts': 'two\n' });
    execFileSync('git', ['-C', folder, '-c', 'user.name=x', '-c', 'user.email=x@localhost', 'commit', '-qam', 'Done']);
    fs.rmSync(path.join(folder, '.git'), { recursive: true });
  });
  expect(t.names()).toEqual(['src/cart.ts']);
});

it('tells a change that was applied before in another project, also when that file was changed on the Mac', async () => {
  const t = shopGround({ LICENSE: '2026\n' });
  await t.answer((folder) => write(folder, { LICENSE: '2027\n' }));
  await t.apply();
  const blog = t.addProject('blog', { LICENSE: '2026\n' });
  await t.project.choose(t.threadId, { project: blog.id, media: false, suggests: true });
  await t.answer(() => {});
  write(blog.path, { LICENSE: 'MIT\n' });
  await t.answer((folder) => write(folder, { LICENSE: '2027\n' }));
  expect(t.file('LICENSE')).toMatchObject({ state: 'clash' });
});
