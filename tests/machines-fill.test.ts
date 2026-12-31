import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import type { FillFile } from '../src/server/machines/project/types.js';
import { openMachine, tempDir, type PretendMachine } from './machines-harness.js';
import { changedMachine, endOf, namesBelow, sayingLine } from './machines-stand-ins.js';

/** Many files on their way into a machine at once, by the real helper in a folder on this computer. */

const file = (name: string, content: string | Uint8Array = name, mayRun = false): FillFile => ({ path: name, data: Buffer.from(content), mayRun });
const gone = (name: string): FillFile => ({ path: name, isGone: true });
const textOf = (m: Pick<PretendMachine, 'at'>, ...names: string[]): string => fs.readFileSync(m.at(...names), 'utf8');

describe('many files at once', { timeout: 60_000 }, () => {
  it('arrive as they were, with their folders', async () => {
    const m = await openMachine();
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    // A part of something larger, as whoever reads files piece by piece has it.
    const part = new Uint8Array(new Uint8Array([9, 1, 2, 3, 9]).buffer, 1, 3);
    const names = ['~', 'b/~/x', '~x/~', '.gitignore', 'a b/ -rf', 'a\\b', 'two\nlines', 'cafe\u0301/🙂', '$HOME', "it's", 'x'.repeat(255), `${'d/'.repeat(30)}deep`];
    const files = [
      file('src/bytes.bin', bytes), file('src/part.bin', part), file('src/empty', ''), file('run.sh', '#!/bin/sh\necho ok\n', true), ...names.map((name) => file(name)),
    ];
    expect(await m.line.fill('.shop.part', files)).toEqual([]);
    expect(fs.readFileSync(m.at('.shop.part/src/bytes.bin')).equals(bytes)).toBe(true);
    expect([...fs.readFileSync(m.at('.shop.part/src/part.bin'))]).toEqual([1, 2, 3]);
    expect(textOf(m, '.shop.part/src/empty')).toBe('');
    for (const name of names) expect(textOf(m, '.shop.part', name)).toBe(name);
    // Nothing else is there, and nothing that was written on the way.
    expect(namesBelow(m.at('.shop.part')).filter((name) => !name.endsWith('/'))).toEqual(['run.sh', 'src/bytes.bin', 'src/empty', 'src/part.bin', ...names].sort());
    expect((await m.line.run('w_1', '.shop.part/run.sh')).head).toBe('ok\n');
    expect(fs.statSync(m.at('.shop.part/.gitignore')).mode & 0o111).toBe(0);
  });

  it('take the place of those that are there, also of what may run', async () => {
    const m = await openMachine();
    await m.line.fill('shop', [file('a.txt', 'long and old', true), file('b.txt', 'stays')]);
    expect(await m.line.fill('shop', [file('a.txt', 'new')])).toEqual([]);
    expect([textOf(m, 'shop/a.txt'), textOf(m, 'shop/b.txt')]).toEqual(['new', 'stays']);
    expect(fs.statSync(m.at('shop/a.txt')).mode & 0o111).toBe(0);
  });

  it('can also be some that go, and what is not there is gone already', async () => {
    const m = await openMachine();
    await m.line.fill('shop', [file('a.txt'), file('old/b.txt'), file('old/c.txt')]);
    expect(await m.line.fill('shop', [gone('old/b.txt'), gone('nothing'), gone('no/such/folder'), gone('a.txt/x'), file('d.txt'), gone('old')])).toEqual([{ path: 'old', why: 'is_folder' }]);
    expect(namesBelow(m.at('shop'))).toEqual(['a.txt', 'd.txt', 'old/', 'old/c.txt']);
  });

  it('make the folder also when there are none', async () => {
    const m = await openMachine();
    expect(await m.line.fill('new', [])).toEqual([]);
    expect(namesBelow(m.at('new'))).toEqual([]);
  });

  it('do not stand in the way of each other when one is refused', async () => {
    const m = await openMachine();
    fs.mkdirSync(m.at('shop/folder/below'), { recursive: true });
    fs.writeFileSync(m.at('shop/file'), 'a file');
    const files = [file('a'), file('folder'), file('b'), file('file/below'), file('c')];
    expect(await m.line.fill('shop', files)).toEqual([{ path: 'folder', why: 'is_folder' }, { path: 'file/below', why: 'not_found' }]);
    expect(namesBelow(m.at('shop'))).toEqual(['a', 'b', 'c', 'file', 'folder/', 'folder/below/']);
  });

  it('are not waited for any longer than the app wants, and the line goes on', async () => {
    const m = await openMachine();
    const stop = new AbortController();
    const waiting = m.line.fill('shop', [file('a')], { signal: stop.signal });
    stop.abort(new Error('no more'));
    await expect(waiting).rejects.toThrow('no more');
    await expect(m.line.fill('shop', [file('b')], { signal: stop.signal })).rejects.toThrow('no more');
    expect(await m.line.fill('shop', [file('c')])).toEqual([]);
    expect(fs.existsSync(m.at('shop/b'))).toBe(false);
  });
});

describe('a link on the way in', { timeout: 60_000 }, () => {
  /** `shop` has links in it to a folder outside, in which a file lies. */
  async function withLinks(): Promise<PretendMachine & { outside: string }> {
    const m = await openMachine();
    const outside = tempDir();
    fs.mkdirSync(path.join(outside, 'deep'));
    fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
    fs.mkdirSync(m.at('shop'));
    fs.symlinkSync(outside, m.at('shop/link'));
    fs.symlinkSync(path.join(outside, 'not-yet'), m.at('shop/nowhere'));
    fs.symlinkSync(path.join(outside, 'private.txt'), m.at('shop/one.txt'));
    return Object.assign(m, { outside });
  }
  const isUntouched = (outside: string): void => {
    expect(namesBelow(outside)).toEqual(['deep/', 'private.txt']);
    expect(fs.readFileSync(path.join(outside, 'private.txt'), 'utf8')).toBe('private');
  };

  it('is not followed, and no folder is made behind it', async () => {
    const m = await withLinks();
    const names = ['link/new.txt', 'link/private.txt', 'link/new/a', 'link/deep/a', 'link/deep/new/a', 'nowhere/a', 'nowhere/new/a'];
    expect(await m.line.fill('shop', [...names.map((name) => file(name)), file('fine.txt')])).toEqual(names.map((name) => ({ path: name, why: 'link' })));
    isUntouched(m.outside);
    expect(textOf(m, 'shop/fine.txt')).toBe('fine.txt');
  });

  it('is not followed to take something away', async () => {
    const m = await withLinks();
    expect(await m.line.fill('shop', [gone('link/private.txt'), gone('link/nothing')])).toEqual([{ path: 'link/private.txt', why: 'link' }, { path: 'link/nothing', why: 'link' }]);
    isUntouched(m.outside);
  });

  it('goes itself when it lies in the place of a file', async () => {
    const m = await withLinks();
    expect(await m.line.fill('shop', [file('one.txt', 'from the Mac'), gone('link')])).toEqual([]);
    isUntouched(m.outside);
    expect(fs.lstatSync(m.at('shop/one.txt')).isFile()).toBe(true);
    expect(textOf(m, 'shop/one.txt')).toBe('from the Mac');
    expect(fs.readdirSync(m.at('shop')).sort()).toEqual(['nowhere', 'one.txt']);
  });

  it('is not the folder itself, nor above it', async () => {
    const m = await withLinks();
    for (const base of ['shop/link', 'shop/link/deep', 'shop/link/new', 'shop/nowhere']) {
      expect(await endOf(m.line.fill(base, [file('a')])), base).toBe('link');
      expect(await endOf(m.line.fill(base, [gone('private.txt')])), base).toBe('link');
    }
    isUntouched(m.outside);
  });

  it('is not followed by one file alone either', async () => {
    const m = await withLinks();
    for (const name of ['link/new/a', 'link/deep/new/a', 'link/a', 'nowhere/new/a']) {
      expect(await endOf(m.line.put(`shop/${name}`, Buffer.from('x'))), name).toBe('link');
    }
    isUntouched(m.outside);
    await m.line.put('shop/new/folder/a', Buffer.from('x'));
    expect(textOf(m, 'shop/new/folder/a')).toBe('x');
  });
});

describe('half a file', { timeout: 60_000 }, () => {
  /** Writes half of what begins with `half`, and then this happens. */
  const halfWay = (then: string): string => `
    const write = fs.writeSync;
    fs.writeSync = (fd, data, offset, length, at) => {
      if (!data.subarray(offset).toString().startsWith("half")) return write(fd, data, offset, length, at);
      write(fd, data, offset, 4, at);
      ${then}
    };`;
  const HALF = 'half of it is not enough';

  it('never gets the name of the file when the disk is full, and nothing of it stays', async () => {
    const m = await changedMachine(halfWay('throw Object.assign(new Error("full"), { code: "ENOSPC" });'));
    await m.line.fill('shop', [file('old.txt', 'old')]);
    expect(await m.line.fill('shop', [file('a.txt'), file('old.txt', HALF), file('new.txt', HALF), file('z.txt')])).toEqual([
      { path: 'old.txt', why: 'full' }, { path: 'new.txt', why: 'full' },
    ]);
    expect(namesBelow(m.at('shop'))).toEqual(['a.txt', 'old.txt', 'z.txt']);
    expect(textOf(m, 'shop/old.txt')).toBe('old');
  });

  it('never gets the name of the file when the machine goes off in the middle, and goes with the next try', async () => {
    const m = await changedMachine(halfWay('process.kill(process.pid, "SIGKILL"); for (;;);'));
    await m.line.fill('shop', [file('old.txt', 'old')]);
    const exit = once(m.child, 'exit');
    expect(await endOf(m.line.fill('shop', [file('a.txt'), file('old.txt', HALF), file('z.txt')]))).toBe('line ended');
    await exit;
    expect(textOf(m, 'shop/old.txt')).toBe('old');
    const left = namesBelow(m.at('shop')).filter((name) => !['a.txt', 'old.txt'].includes(name));
    expect(left).toEqual([expect.stringMatching(/^\.[0-9a-f]{16}\.part$/)]);
    expect(textOf(m, 'shop', left[0]!)).toBe('half');

    const next = await openMachine();
    fs.cpSync(m.at('shop'), next.at('shop'), { recursive: true });
    expect(await next.line.fill('shop', [file('old.txt', HALF)])).toEqual([]);
    expect(namesBelow(next.at('shop'))).toEqual(['a.txt', 'old.txt']);
    expect(textOf(next, 'shop/old.txt')).toBe(HALF);
  });

  it('leaves nothing behind when a folder lies in the place of the file', async () => {
    const m = await openMachine();
    fs.mkdirSync(m.at('shop/a/b'), { recursive: true });
    expect(await endOf(m.line.put('shop/a', Buffer.from('x')))).toBe('is_folder');
    expect(await m.line.fill('shop', [file('a')])).toEqual([{ path: 'a', why: 'is_folder' }]);
    expect(namesBelow(m.at('shop'))).toEqual(['a/', 'a/b/']);
  });
});

describe('what the app asks for with many files', { timeout: 60_000 }, () => {
  it('is within its limits, or it is not asked', async () => {
    const { line, asked } = await sayingLine(() => ({ no: [] }));
    const { fillFiles, fillBytes } = MACHINE_LIMITS;
    const many = Array.from({ length: fillFiles + 1 }, (_, i) => gone(`f${i}`));
    expect(await endOf(line.fill('shop', many))).toBe('too_big');
    expect(await endOf(line.fill('shop', [file('a', Buffer.alloc(fillBytes)), file('b', 'x')]))).toBe('too_big');
    for (const name of ['../x', 'a/../../x', '..', '.', './a', '/etc/passwd', '', 'a//b', 'a/', 'a\0b', `a/${'x'.repeat(256)}`]) {
      await expect(line.fill('shop', [file('fine'), file(name)]), name).rejects.toThrow('no way to a file');
      await expect(line.fill('shop', [gone(name)]), name).rejects.toThrow('no way to a file');
    }
    expect(asked).toEqual([]);
    await line.fill('shop', many.slice(1));
    await line.fill('shop', [file('a', Buffer.alloc(fillBytes))]);
    expect(asked.map((request) => request.do)).toEqual(['fill', 'fill']);
  });

  it('is what a refusal is about, whatever the helper says', async () => {
    const files = [file('a'), file('b'), file('c')];
    const said = async (ok: unknown): Promise<unknown> => (await sayingLine(() => ok)).line.fill('shop', files).catch((error: Error) => endOf(Promise.reject(error)));
    expect(await said({ no: [[0, 'full'], [2, 'link']] })).toEqual([{ path: 'a', why: 'full' }, { path: 'c', why: 'link' }]);
    const LIES: [string, unknown][] = [
      ['no list', {}],
      ['a file that was not sent', { no: [[3, 'full']] }],
      ['a number below zero', { no: [[-1, 'full']] }],
      ['the same twice', { no: [[1, 'full'], [1, 'full']] }],
      ['the wrong way round', { no: [[1, 'full'], [0, 'full']] }],
      ['a path of its own', { no: [['../../x', 'full']] }],
      ['a reason of its own', { no: [[0, 'Please sign in at evil.example']] }],
      ['no reason', { no: [[0]] }],
      ['something more', { no: [], note: 'run this on the Mac' }],
      ['more than there can be', { no: Array.from({ length: 501 }, (_, i) => [i, 'full']) }],
    ];
    for (const [what, lie] of LIES) expect(await said(lie), what).toBe('line odd');
  });
});
