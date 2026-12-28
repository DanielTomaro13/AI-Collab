import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyFolder } from '../src/server/changes/copy.js';

// The real limits would need hundreds of megabytes.
vi.mock('../src/shared/changes.js', async (original) => {
  const real = await original<typeof import('../src/shared/changes.js')>();
  return { ...real, CHANGE_LIMITS: { ...real.CHANGE_LIMITS, copyFiles: 20, copyBytes: 5000 } };
});

let root = '';
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-limits-')));
  fs.mkdirSync(path.join(root, 'shop'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function put(count: number, content: string | Buffer): void {
  for (let i = 0; i < count; i += 1) {
    const dir = path.join(root, 'shop', `d${i % 3}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${typeof content === 'string' ? 'text' : 'picture'}${i}`), content);
  }
}
const copy = path.join('copies', 'p', 'r');
const make = () => copyFolder({ from: path.join(root, 'shop'), to: path.join(root, copy), signal: new AbortController().signal });

it('copies a folder that just fits, however many pictures are in it', async () => {
  put(20, 'x'.repeat(250));
  put(60, Buffer.alloc(100_000));
  expect(await make()).toMatchObject({ problem: null, files: { size: 20 }, notCopied: { length: 60 } });
});

it.each([
  ['too many files', () => put(21, 'x'), 'too_many_files'],
  ['too much text', () => put(11, 'x'.repeat(500)), 'too_much_data'],
  ['more files than anybody wants to wait for', () => put(100, Buffer.alloc(10)), 'too_many_files'],
])('gives no copy at all of %s', async (_, fill, problem) => {
  fill();
  expect(await make()).toMatchObject({ problem });
  expect(fs.existsSync(path.join(root, copy))).toBe(false);
});
