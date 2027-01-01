import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { walkFolder } from '../src/server/changes/copy.js';
import { readRealBytes, readRealFile, textIn } from '../src/server/changes/read.js';
import type { CopyResult, WalkFolder } from '../src/server/changes/types.js';
import { CHANGE_LIMITS, type FileReason } from '../src/shared/changes.js';

/** The way through a project folder that every copy takes, and what is read there. */

/** A key that no service ever gave out, put together here so that no scanner finds it in this file. */
const KEY = ['AK', 'IA', 'Q7ZD2MWX4KRT9BNC'].join('');
const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0xff]);
const onMac = process.platform === 'darwin';
const never = new AbortController().signal;

let root = '';
let shop = '';
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-walk-')));
  shop = path.join(root, 'shop');
  fs.mkdirSync(shop);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function put(files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(shop, name)), { recursive: true });
    fs.writeFileSync(path.join(shop, name), content);
  }
}
type File = Parameters<WalkFolder>[0]['file'];
const plain: File = async () => ({ bytes: 1, mode: 0o644 });
const leftOut = ({ notCopied }: CopyResult) => Object.fromEntries(notCopied.map((file) => [file.path, file.why]));

describe('walking through a folder', () => {
  it('tells every folder before what is in it, and gives the files in the order of their names', async () => {
    put({ 'b.js': '', 'a/deep/er/x.js': '', 'a/y.js': '', 'c/z.js': '' });
    fs.mkdirSync(path.join(shop, 'empty'));
    const seen: string[] = [];
    const walked = await walkFolder({
      from: shop,
      signal: never,
      folder: async (name) => {
        seen.push(`${name}/`);
        return null;
      },
      file: async (name) => {
        seen.push(name);
        return { bytes: 5, mode: 0o755 };
      },
    });
    expect(walked).toEqual({
      files: new Map(['a/deep/er/x.js', 'a/y.js', 'b.js', 'c/z.js'].map((name) => [name, { mode: 0o755 }])),
      notCopied: [],
      problem: null,
    });
    expect([...seen].sort()).toEqual(['a/', 'a/deep/', 'a/deep/er/', 'a/deep/er/x.js', 'a/y.js', 'b.js', 'c/', 'c/z.js', 'empty/']);
    for (const name of seen.filter((one) => one !== 'b.js' && one.split('/').filter(Boolean).length > 1)) {
      const above = `${path.dirname(name.replace(/\/$/, ''))}/`;
      expect(seen.indexOf(above), name).toBeLessThan(seen.indexOf(name));
    }
  });

  it('never tells what may not leave the folder', async () => {
    put({
      '.env': 'x', '.env.example': 'x', 'id_rsa': 'x', 'keys/server.pem': 'x', '.git/HEAD': 'x', 'node_modules/a/i.js': 'x', '.claude/settings.json': '{}',
      'bad\u200bname.js': 'x', '.ai-collab-s1-0.tmp': 'x', 'src/a.js': 'x',
      ...(onMac ? {} : { 'Read.me': 'x', 'read.me': 'x' }),
    });
    fs.symlinkSync(root, path.join(shop, 'up'));
    fs.symlinkSync('src/a.js', path.join(shop, 'link.js'));
    execFileSync('mkfifo', [path.join(shop, 'pipe')]);
    const told: string[] = [];
    const walked = await walkFolder({
      from: shop,
      signal: never,
      folder: async (name) => (told.push(name), null),
      file: async (name) => (told.push(name), { bytes: 1, mode: 0o644 }),
    });
    expect(told.sort()).toEqual([...(onMac ? [] : ['Read.me']), 'keys', 'src', 'src/a.js']);
    expect(leftOut(walked)).toEqual({
      '.env': 'secret_name', '.env.example': 'secret_name', 'id_rsa': 'secret_name', 'keys/server.pem': 'secret_name', '.git': 'tool_folder',
      'node_modules': 'tool_folder', '.claude': 'agent_settings', 'bad\u200bname.js': 'bad_name', '.ai-collab-s1-0.tmp': 'tool_folder',
      'up': 'link', 'link.js': 'link', 'pipe': 'not_a_file', ...(onMac ? {} : { 'read.me': 'same_name' }),
    });
  });

  it('takes a reason for a file and for a whole folder', async () => {
    put({ 'long/a.js': '', 'b.csv': '', 'c.js': '' });
    const told: string[] = [];
    const walked = await walkFolder({
      from: shop,
      signal: never,
      folder: async () => 'bad_name',
      file: async (name) => (told.push(name), name === 'b.csv' ? 'too_big' : { bytes: 1, mode: 0o600 }),
    });
    expect(told.sort()).toEqual(['b.csv', 'c.js']);
    expect([[...walked.files.keys()], leftOut(walked)]).toEqual([['c.js'], { 'b.csv': 'too_big', long: 'bad_name' }]);
  });

  it('counts the bytes that it is told, and ends when they are too many', async () => {
    put({ 'a.js': '', 'b.js': '', 'c.js': '' });
    const half: File = async () => ({ bytes: CHANGE_LIMITS.copyBytes / 2, mode: 0o644 });
    expect(await walkFolder({ from: shop, signal: never, file: half })).toMatchObject({ problem: 'too_much_data' });
    fs.rmSync(path.join(shop, 'c.js'));
    expect(await walkFolder({ from: shop, signal: never, file: half })).toMatchObject({ problem: null, files: { size: 2 } });
  });

  it('says when the folder is not there, or a link has taken its place', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.symlinkSync(shop, elsewhere);
    const file = vi.fn(plain);
    put({ 'a.js': '' });
    for (const from of [path.join(root, 'none'), elsewhere, path.join(shop, 'a.js')]) {
      expect(await walkFolder({ from, signal: never, file }), from).toMatchObject({ problem: 'folder_missing', files: { size: 0 } });
    }
    expect(file).not.toHaveBeenCalled();
    // Gone in the middle, for example with its disk.
    const vanishes: File = async () => {
      fs.rmSync(shop, { recursive: true });
      throw new Error('It is gone.');
    };
    expect(await walkFolder({ from: shop, signal: never, file: vanishes })).toMatchObject({ problem: 'folder_missing' });
  });

  it('ends with the trouble of whoever takes the files, and as soon as it is stopped', async () => {
    put({ 'a.js': '', 'b/c.js': '' });
    const fails = (err: Error) => walkFolder({ from: shop, signal: never, file: async () => { throw err; } });
    await expect(fails(new Error('The line is gone.'))).rejects.toThrow('The line is gone.');
    expect(await fails(Object.assign(new Error('full'), { code: 'ENOSPC' }))).toMatchObject({ problem: 'no_space' });
    const stop = new AbortController();
    const told: string[] = [];
    const walk = walkFolder({
      from: shop,
      signal: stop.signal,
      file: async (name) => {
        told.push(name);
        stop.abort(new Error('Stopped.'));
        return { bytes: 1, mode: 0o644 };
      },
    });
    await expect(walk).rejects.toThrow('Stopped.');
    expect(told).toEqual(['a.js']);
    // Also when nothing comes after this folder.
    fs.rmSync(path.join(shop, 'b'), { recursive: true });
    put(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`${i}.js`, ''])));
    const other = new AbortController();
    const files = vi.fn<File>(async () => {
      other.abort(new Error('Stopped.'));
      return { bytes: 1, mode: 0o644 };
    });
    await expect(walkFolder({ from: shop, signal: other.signal, file: files })).rejects.toThrow('Stopped.');
    expect(files.mock.calls.length).toBeLessThan(50);
    await expect(walkFolder({ from: shop, signal: stop.signal, file: plain })).rejects.toThrow('Stopped.');
  });
});

describe('reading the bytes of a file', () => {
  const read = (name: string, mostBytes = 1000) => readRealBytes(shop, name, { mostBytes });
  const why = async (name: string, mostBytes?: number) => {
    const real = await read(name, mostBytes);
    return real.found === 'refused' ? real.why : real.found;
  };

  it('gives them whole, whatever is in them, with the same stamp as a text', async () => {
    put({ 'logo.png': PICTURE, 'a.txt': 'a\r\n' });
    fs.chmodSync(path.join(shop, 'logo.png'), 0o750);
    const picture = await read('logo.png');
    expect(picture).toMatchObject({ found: 'bytes', mode: 0o750 });
    expect(picture.found === 'bytes' && picture.data.equals(PICTURE)).toBe(true);
    const [bytes, text] = [await read('a.txt'), await readRealFile(shop, 'a.txt')];
    expect(bytes).toEqual({ found: 'bytes', data: Buffer.from('a\r\n'), mode: text.found === 'text' && text.mode, stamp: text.found === 'text' && text.stamp });
    // A text is still taken for none as soon as there is a zero in it.
    expect(await readRealFile(shop, 'logo.png')).toEqual({ found: 'refused', why: 'not_text' });
  });

  it('refuses by the name, through a link, over the limit, and what is no file', async () => {
    put({ '.env': 'x', 'real/a.txt': 'x', 'ten': '0123456789' });
    fs.symlinkSync('real', path.join(shop, 'folder-link'));
    fs.symlinkSync('real/a.txt', path.join(shop, 'file-link'));
    expect(await Promise.all(['.env', '../shop/ten', 'folder-link/a.txt', 'file-link', 'real', 'none', 'real/a.txt'].map((name) => why(name)))).toEqual([
      'secret_name', 'outside', 'link', 'link', 'not_a_file', 'nothing', 'bytes',
    ]);
    expect([await why('ten', 10), await why('ten', 9)]).toEqual(['bytes', 'too_big']);
  });

  it('never gives half of a file that is being saved', async () => {
    put({ 'logo.png': PICTURE });
    const lstat = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation((async (...args: Parameters<typeof lstat>) => {
      fs.appendFileSync(path.join(shop, 'logo.png'), 'x');
      return lstat(...args);
    }) as typeof lstat);
    expect(await why('logo.png')).toBe('being_saved');
  });
});

it('takes bytes for a text only when they are one without a key', () => {
  const why = (data: Buffer | string): FileReason | 'text' => {
    const read = textIn(Buffer.from(data));
    return 'why' in read ? read.why : 'text';
  };
  expect(textIn(Buffer.from('\ufeffa\r\n\u00e4\u{1f600}'))).toEqual({ text: '\ufeffa\r\n\u00e4\u{1f600}' });
  expect(textIn(Buffer.alloc(0))).toEqual({ text: '' });
  expect(why(PICTURE)).toBe('not_text');
  expect(why(Buffer.concat([Buffer.alloc(20_000, 'a'), Buffer.from([0])]))).toBe('not_text');
  expect(why(Buffer.from([0x63, 0xe9, 10]))).toBe('not_text');
  expect(why(`key = ${KEY}\n`)).toBe('secret_text');
  expect(why(Buffer.alloc(CHANGE_LIMITS.fileBytes, 'a'))).toBe('text');
  expect(why(Buffer.alloc(CHANGE_LIMITS.fileBytes + 1, 'a'))).toBe('too_big');
});
