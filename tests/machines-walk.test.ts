import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import type { MachineLine } from '../src/server/machines/line.js';
import type { FillFile, WalkEntry } from '../src/server/machines/project/types.js';
import { later, openMachine, tempDir, type PretendMachine } from './machines-harness.js';
import { changedMachine, endOf, namesBelow, sayingLine } from './machines-stand-ins.js';

/** What lies in a folder of a machine, by the real helper in a folder on this computer, and by one that lies. */

const { listed, walkedBytes, mediaFileBytes } = MACHINE_LIMITS;
const MB = 1024 * 1024;
const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');

/** All answers, one after the other, as the app asks for them. `between` comes after each one. */
async function answersOf(
  line: MachineLine, base: string, o: { skip?: string[]; between?: (last: string, i: number) => unknown } = {},
): Promise<WalkEntry[][]> {
  const answers: WalkEntry[][] = [];
  for (let after: string | undefined; ; ) {
    const { entries, isAll } = await line.walk(base, { skip: o.skip ?? [], after });
    answers.push(entries);
    if (isAll) return answers;
    if (answers.length > 300) throw new Error('This look does not come to an end.');
    after = entries.at(-1)!.path;
    await o.between?.(after, answers.length);
  }
}
const pathsOf = (answers: WalkEntry[][]): string[] => answers.flat().map((entry) => entry.path);

function write(m: Pick<PretendMachine, 'at'>, name: string, content: string | Buffer = name): void {
  fs.mkdirSync(path.dirname(m.at(name)), { recursive: true });
  fs.writeFileSync(m.at(name), content);
}
/** A file of this size that takes no room. */
function wide(m: PretendMachine, name: string, bytes: number): void {
  write(m, name, '');
  fs.truncateSync(m.at(name), bytes);
}

describe('a look at everything in a folder', { timeout: 60_000 }, () => {
  it('says what is there, with its size, its content and its time', async () => {
    const m = await openMachine();
    write(m, 'shop/src/a.ts', 'text');
    write(m, 'shop/empty', '');
    write(m, 'shop/run.sh', '#!/bin/sh\n');
    fs.chmodSync(m.at('shop/run.sh'), 0o755);
    fs.symlinkSync('src', m.at('shop/link'));
    execFileSync('mkfifo', [m.at('shop/pipe')]);
    for (const name of ['src/a.ts', 'empty', 'run.sh']) fs.utimesSync(m.at('shop', name), 2_000_000_000, 2_000_000_000);
    const began = Date.now();
    const { entries, isAll, now } = await m.line.walk('shop', { skip: [] });
    const at = { mayRun: false, changedAt: 2_000_000_000_000 };
    const none = { bytes: 0, mayRun: false, digest: null, changedAt: expect.any(Number) };
    expect(entries).toEqual([
      { ...at, path: 'empty', kind: 'file', bytes: 0, digest: sha256('') },
      { ...none, path: 'link', kind: 'link' },
      { ...none, path: 'pipe', kind: 'other' },
      { ...at, path: 'run.sh', kind: 'file', bytes: 10, mayRun: true, digest: sha256('#!/bin/sh\n') },
      { ...none, path: 'src', kind: 'folder' },
      { ...at, path: 'src/a.ts', kind: 'file', bytes: 4, digest: sha256('text') },
    ]);
    expect(isAll).toBe(true);
    expect(now).toBeGreaterThanOrEqual(began);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it('takes a file that brings an old time along for as new as it is here', async () => {
    const m = await openMachine();
    write(m, 'shop/a.ts', 'one');
    write(m, 'other.ts', 'two');
    fs.utimesSync(m.at('other.ts'), 1_700_000_000, 1_700_000_000);
    // The system may count in steps of some milliseconds.
    const began = Date.now() - 1_000;
    fs.renameSync(m.at('other.ts'), m.at('shop/a.ts'));
    const [entry] = (await m.line.walk('shop', { skip: [] })).entries;
    expect(entry).toMatchObject({ path: 'a.ts', digest: sha256('two') });
    expect(entry!.changedAt).toBeGreaterThan(began);
    // A list of files shows the time that the file has.
    expect((await m.line.list('shop', 0)).entries[0]).toMatchObject({ changedAt: 1_700_000_000_000 });
  });

  it('has everything in a folder right after it', async () => {
    const m = await openMachine();
    // No two of them are the same for a Mac.
    const files = ['a/b', 'a/b c/d', 'a b', 'a-b', 'a.txt', 'a0', 'B/z', 'Z', '🙂/🙂', '\ufb01/x', 'é', 'e\u0301x', '\t', 'a/\t/x', 'a\t'];
    for (const name of files) write(m, `shop/${name}`);
    const [entries] = await answersOf(m.line, 'shop');
    const all = namesBelow(m.at('shop')).map((name) => name.replace(/\/$/, ''));
    expect(entries!.map((entry) => entry.path)).toEqual(all.sort((a, b) => (a.replaceAll('/', '\0') < b.replaceAll('/', '\0') ? -1 : 1)));
    expect(entries!.slice(0, 6).map((entry) => entry.path)).toEqual(['\t', 'B', 'B/z', 'Z', 'a', 'a/\t']);
    // A folder further down is looked at in the same way.
    expect((await m.line.walk('shop/a', { skip: [] })).entries.map((entry) => entry.path)).toEqual(['\t', '\t/x', 'b', 'b c', 'b c/d']);
  });

  it('does not go into some folders, however their names are written', async () => {
    const m = await openMachine();
    for (const name of ['node_modules/x/y', 'src/Pods/x', 'src/build/x', 'src/builds/x', 'web/build']) write(m, `shop/${name}`);
    expect(pathsOf(await answersOf(m.line, 'shop', { skip: ['node_modules', 'pods', 'Build'] }))).toEqual([
      'node_modules', 'src', 'src/Pods', 'src/build', 'src/builds', 'src/builds/x', 'web', 'web/build',
    ]);
    // It also does not when it goes on from there.
    expect((await m.line.walk('shop', { skip: ['node_modules'], after: 'node_modules' })).entries[0]!.path).toBe('src');
  });

  it('says when there is no such folder', async () => {
    const m = await openMachine();
    write(m, 'file');
    fs.mkdirSync(m.at('empty'));
    expect(await endOf(m.line.walk('nothing', { skip: [] }))).toBe('not_found');
    expect(await endOf(m.line.walk('file', { skip: [] }))).toBe('not_found');
    expect(await m.line.walk('empty', { skip: [] })).toMatchObject({ entries: [], isAll: true });
  });

  it('comes in as many answers as it takes', async () => {
    const m = await openMachine();
    for (let i = 0; i < 2 * listed + 200; i += 1) write(m, `shop/${i % 7}/${i % 3}/${i}`);
    const answers = await answersOf(m.line, 'shop');
    expect(answers.map((entries) => entries.length)).toEqual([listed, listed, 200 + 7 + 21]);
    expect(new Set(pathsOf(answers)).size).toBe(2 * listed + 228);
    // Names can be so long that fewer fit into one answer.
    const long = 'ü'.repeat(120);
    for (let i = 0; i < 700; i += 1) write(m, `long/${long}/${long}/${i}`);
    const more = await answersOf(m.line, 'long');
    expect(more.length).toBeGreaterThan(1);
    expect(pathsOf(more)).toHaveLength(702);
    expect(m.line.ended).toBeNull();
  });

  it('reads only so much for one answer, and nothing of a file that is too large', async () => {
    const m = await openMachine();
    for (let i = 0; i < 10; i += 1) wide(m, `shop/${i}`, 20 * MB);
    wide(m, 'shop/just', mediaFileBytes);
    wide(m, 'shop/over', mediaFileBytes + 1);
    const answers = await answersOf(m.line, 'shop');
    for (const entries of answers) {
      const read = entries.reduce((sum, { digest, bytes }) => sum + (digest ? bytes : 0), 0);
      expect(read).toBeLessThanOrEqual(walkedBytes);
    }
    expect(answers.length).toBe(4);
    const digests = Object.fromEntries(answers.flat().map((entry) => [entry.path, entry.digest]));
    expect(digests).toMatchObject({ 0: sha256(Buffer.alloc(20 * MB)), just: sha256(Buffer.alloc(mediaFileBytes)), over: null });
  });

  it('goes on behind the last name, whatever comes and goes meanwhile', async () => {
    const m = await openMachine();
    const name = (i: number): string => `shop/f${String(i).padStart(5, '0')}`;
    for (let i = 0; i < 3 * listed; i += 1) write(m, name(i));
    const answers = await answersOf(m.line, 'shop', {
      between: (last, i) => {
        if (i !== 1) return;
        expect(`shop/${last}`).toBe(name(listed - 1));
        // The last one itself goes, one behind it goes, and one comes before it and one behind it.
        fs.rmSync(m.at(`shop/${last}`));
        fs.rmSync(m.at(name(listed + 5)));
        write(m, 'shop/a-new-one');
        write(m, 'shop/g');
      },
    });
    const all = pathsOf(answers);
    expect(all).toHaveLength(3 * listed);
    expect(all.at(-1)).toBe('g');
    expect(all).not.toContain('a-new-one');
  });

  it('goes on when the folder that it was in is gone, or is something else', async () => {
    for (const change of ['gone', 'a file', 'another folder'] as const) {
      const m = await openMachine();
      for (let i = 0; i < listed + 10; i += 1) write(m, `shop/b/c/${String(i).padStart(5, '0')}`);
      for (const other of ['a', 'b/d', 'c']) write(m, `shop/${other}`);
      const answers = await answersOf(m.line, 'shop', {
        between: (last) => {
          expect(last).toMatch(/^b\/c\/\d+$/);
          fs.rmSync(m.at('shop/b/c'), { recursive: true });
          if (change === 'a file') write(m, 'shop/b/c');
          if (change === 'another folder') for (const other of ['0', '1']) write(m, `shop/b/c/${other}`);
        },
      });
      expect(answers[1]!.map((entry) => entry.path), change).toEqual([...(change === 'another folder' ? ['b/c/1'] : []), 'b/d', 'c']);
    }
  });

  it('reads a large folder only when something in it has changed', async () => {
    const reads = path.join(tempDir(), 'reads');
    const m = await changedMachine(`
      const read = fs.readdirSync;
      fs.readdirSync = (place) => {
        if (String(place).endsWith("/large")) fs.appendFileSync(${JSON.stringify(reads)}, "x");
        return read(place);
      };`);
    const name = (i: number): string => `shop/large/${String(i).padStart(5, '0')}`;
    fs.mkdirSync(m.at('shop/large'), { recursive: true });
    for (let i = 0; i < 12_000; i += 1) fs.writeFileSync(m.at(name(i)), '');
    // Some systems keep the time of a folder only roughly.
    const changedAt = 2_000_000_000;
    const answers = await answersOf(m.line, 'shop', {
      between: (_, i) => {
        if (i !== 5) return;
        write(m, 'shop/large/zz');
        fs.rmSync(m.at(name(11_999)));
        fs.utimesSync(m.at('shop/large'), changedAt, changedAt);
      },
    });
    const all = pathsOf(answers);
    expect(all).toHaveLength(12_001);
    expect(all.at(-1)).toBe('large/zz');
    expect(answers.length).toBeGreaterThan(10);
    expect(fs.readFileSync(reads, 'utf8')).toBe('xx');
    // A new look begins anew, also when the folder says that nothing has changed.
    write(m, 'shop/large/zzz');
    fs.utimesSync(m.at('shop/large'), changedAt, changedAt);
    expect(pathsOf(await answersOf(m.line, 'shop')).at(-1)).toBe('large/zzz');
    expect(fs.readFileSync(reads, 'utf8')).toBe('xxx');
  });

  it('does not take what cannot be opened for empty', async () => {
    const m = await changedMachine(`
      for (const name of ["openSync", "readdirSync"]) {
        const real = fs[name];
        fs[name] = (place, ...more) => {
          if (String(place).endsWith("closed")) throw Object.assign(new Error("no"), { code: "EACCES" });
          return real(place, ...more);
        };
      }`);
    write(m, 'shop/a/closed/x');
    write(m, 'shop/b/closed');
    const { entries } = await m.line.walk('shop', { skip: [] });
    expect(entries.map(({ path: name, kind }) => [name, kind])).toEqual([['a', 'folder'], ['a/closed', 'other'], ['b', 'folder'], ['b/closed', 'other']]);
  });

  it('comes through with a size that is no number for the app, and with what goes at that moment', async () => {
    const m = await changedMachine(`
      const look = fs.lstatSync;
      fs.lstatSync = (place, o) => {
        if (String(place).endsWith("/going") && look(place, { throwIfNoEntry: false })) fs.unlinkSync(place);
        const seen = look(place, o);
        return String(place).endsWith("/endless") ? Object.assign(seen, { size: 2 ** 62 }) : seen;
      };`);
    for (const name of ['a', 'endless', 'going', 'z']) write(m, `shop/${name}`);
    const { entries } = await m.line.walk('shop', { skip: [] });
    expect(entries.map(({ path: name, kind, bytes }) => [name, kind, bytes])).toEqual([['a', 'file', 6], ['endless', 'file', Number.MAX_SAFE_INTEGER], ['z', 'file', 6]]);
    // The same in the list of one folder.
    expect((await m.line.list('shop')).entries.find((entry) => entry.name === 'endless')!.bytes).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('comes through with names that are no text and with folders deeper than any path', async () => {
    const m = await openMachine();
    fs.mkdirSync(m.at('shop'));
    if (process.platform === 'linux') {
      for (const last of [0xfe, 0xff]) fs.writeFileSync(Buffer.concat([Buffer.from(m.at('shop/latin-')), Buffer.from([last])]), 'x');
      fs.writeFileSync(Buffer.concat([Buffer.from(m.at('shop/long-')), Buffer.alloc(250, 0xff)]), 'x');
    }
    // Node cannot delete what it cannot name.
    later(() => execFileSync('rm', ['-rf', m.at('shop')]));
    const deep = 'd'.repeat(200);
    expect((await m.line.run('w_1', `cd shop && LC_ALL=C perl -e 'for (1..40) { mkdir $ARGV[0] and chdir $ARGV[0] or exit 1 }' ${deep}`)).code).toBe(0);
    const answers = await answersOf(m.line, 'shop');
    const all = answers.flat();
    const below = all.filter((entry) => entry.path.startsWith(deep));
    expect(below.at(-1)!.kind).toBe('other');
    expect(below.slice(0, -1).every((entry) => entry.kind === 'folder')).toBe(true);
    expect(below.length).toBeGreaterThan(3);
    const odd = process.platform === 'linux' ? ['latin-\ufffd', `long-${'\ufffd'.repeat(250)}`] : [];
    expect(all.filter((entry) => !below.includes(entry)).map(({ path: name, kind }) => [name, kind])).toEqual(odd.map((name) => [name, 'other']));
    expect(m.line.ended).toBeNull();
  });
});

describe('a link on the way of a look', { timeout: 60_000 }, () => {
  function outside(): string {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'deep'));
    fs.writeFileSync(path.join(dir, 'private.txt'), 'private');
    fs.writeFileSync(path.join(dir, 'deep/private.txt'), 'private');
    return dir;
  }

  it('is not followed, neither to a folder nor to a file', async () => {
    const m = await openMachine();
    const dir = outside();
    write(m, 'shop/z');
    fs.symlinkSync(dir, m.at('shop/folder'));
    fs.symlinkSync(path.join(dir, 'private.txt'), m.at('shop/file'));
    fs.symlinkSync('..', m.at('shop/up'));
    const { entries } = await m.line.walk('shop', { skip: [] });
    expect(entries.map(({ path: name, kind, digest }) => [name, kind, digest])).toEqual([['file', 'link', null], ['folder', 'link', null], ['up', 'link', null], ['z', 'file', sha256('shop/z')]]);
    // Not even when somebody says that this is where it was.
    expect((await m.line.walk('shop', { skip: [], after: 'folder/a' })).entries.map((entry) => entry.path)).toEqual(['up', 'z']);
  });

  it('is not the folder itself, nor above it', async () => {
    const m = await openMachine();
    fs.mkdirSync(m.at('shop'));
    fs.symlinkSync(outside(), m.at('shop/link'));
    for (const base of ['shop/link', 'shop/link/deep']) expect(await endOf(m.line.walk(base, { skip: [] })), base).toBe('link');
  });

  it('is not followed when it comes between two answers', async () => {
    const m = await openMachine();
    const dir = outside();
    for (let i = 0; i < listed + 10; i += 1) write(m, `shop/b/deep/${String(i).padStart(5, '0')}`);
    write(m, 'shop/c');
    const answers = await answersOf(m.line, 'shop', {
      between: () => {
        fs.renameSync(m.at('shop/b'), m.at('b'));
        fs.symlinkSync(dir, m.at('shop/b'));
      },
    });
    expect(answers[1]!.map((entry) => entry.path)).toEqual(['c']);
  });

  it('is not followed when it takes the place of a file just before that is opened', async () => {
    const secret = path.join(outside(), 'private.txt');
    const m = await changedMachine(`
      const look = fs.lstatSync;
      fs.lstatSync = (place, o) => {
        const seen = look(place, o);
        if (String(place).endsWith("/swapped") && seen?.isFile()) {
          fs.unlinkSync(place);
          fs.symlinkSync(${JSON.stringify(secret)}, place);
        }
        return seen;
      };`);
    write(m, 'shop/swapped');
    expect((await m.line.walk('shop', { skip: [] })).entries).toMatchObject([{ path: 'swapped', kind: 'other', digest: null }]);
  });
});

describe('a look by a helper that lies', { timeout: 60_000 }, () => {
  const entry = (name: string, change: object = {}): object => ({ path: name, kind: 'file', bytes: 1, mayRun: false, digest: 'a'.repeat(64), changedAt: 1, ...change });
  const saying = (entries: unknown, change: object = {}) => ({ entries, isAll: true, now: 1, ...change });

  it('is believed as long as what it says is possible', async () => {
    const said = [entry('a', { kind: 'folder', bytes: 0, digest: null }), entry('a/b'), entry('a-b', { mayRun: true }), entry('b', { bytes: 1e15, digest: null })];
    const { line, asked } = await sayingLine(() => saying(said, { isAll: false }));
    expect(await line.walk('shop', { skip: ['Pods'], after: 'Z' })).toEqual(saying(said, { isAll: false }));
    expect(asked).toEqual([expect.objectContaining({ do: 'walk', path: 'shop', skip: ['pods'], after: 'Z' })]);
  });

  const LIES: [string, unknown][] = [
    ['a way out', saying([entry('../x')])],
    ['a way out further down', saying([entry('a/../../x')])],
    ['a whole path', saying([entry('/etc/passwd')])],
    ['the folder itself', saying([entry('.')])],
    ['no name', saying([entry('')])],
    ['a folder without a name', saying([entry('a//b')])],
    ['a name that ends early', saying([entry('a.txt\0.png')])],
    ['a name with half a character', saying([entry('a\ud83d')])],
    ['a name that is too long', saying([entry('x'.repeat(256))])],
    ['a path that is too long', saying([entry('x/'.repeat(3_000) + 'x')])],
    ['the same twice', saying([entry('a'), entry('a')])],
    ['a step back', saying([entry('b'), entry('a')])],
    ['a step back into a folder', saying([entry('a'), entry('a-b'), entry('a/b')])],
    ['the place where it should go on', saying([entry('Z')])],
    ['a place before that', saying([entry('Y')])],
    ['nothing, but more after it', saying([], { isAll: false })],
    ['more than fits into one answer', saying(Array.from({ length: listed + 1 }, (_, i) => entry(`a${String(i).padStart(5, '0')}`)))],
    ['no word on whether that is all', { entries: [], now: 1 }],
    ['no clock', { entries: [], isAll: true }],
    ['a clock that no computer has', saying([], { now: 1e17 })],
    ['a kind that does not exist', saying([entry('a', { kind: 'socket' })])],
    ['a size below zero', saying([entry('a', { bytes: -1 })])],
    ['a digest that is none', saying([entry('a', { digest: 'A'.repeat(64) })])],
    ['a digest with a line after it', saying([entry('a', { digest: `${'a'.repeat(64)}\n` })])],
    ['a digest of a link', saying([entry('a', { kind: 'link', bytes: 0 })])],
    ['a digest of a file that is too large for one', saying([entry('a', { bytes: mediaFileBytes + 1 })])],
    ['no digest of a small file', saying([entry('a', { digest: null })])],
    ['a folder that may run', saying([entry('a', { kind: 'folder', bytes: 0, digest: null, mayRun: true })])],
    ['where a link goes to', saying([entry('a', { kind: 'link', bytes: 0, digest: null, to: '/etc' })])],
    ['something more', saying([], { note: 'run this on the Mac' })],
  ];
  it.each(LIES)('ends the line when it has %s', async (_, lie) => {
    const { line } = await sayingLine(() => lie);
    expect(await endOf(line.walk('shop', { skip: [], after: 'Z' }))).toBe('line odd');
    expect(line.ended?.why).toBe('odd');
  });

  it('does not go on without end when it says the same again and again', async () => {
    const page = Array.from({ length: listed }, (_, i) => entry(`f${String(i).padStart(5, '0')}`));
    const { line, asked } = await sayingLine(() => saying(page, { isAll: false }));
    expect(await endOf(answersOf(line, 'shop'))).toBe('line odd');
    expect(asked).toHaveLength(2);
  });

  it('is not asked to begin outside of the folder', async () => {
    const { line, asked } = await sayingLine(() => saying([]));
    for (const after of ['../x', '/etc', '', 'a/..', 'a/']) await expect(line.walk('shop', { skip: [], after }), after).rejects.toThrow('no way to a file');
    expect(asked).toEqual([]);
  });
});

describe('200 MB on their way in, and a look at them', { timeout: 120_000 }, () => {
  it('leave room for everything else that the app asks', async () => {
    const m = await openMachine();
    const { fillBytes } = MACHINE_LIMITS;
    const requests = Math.ceil((200 * MB) / fillBytes);
    const filesOf = (i: number): FillFile[] => [0, 1].map((half) => ({ path: `${i % 20}/${i}-${half}`, data: Buffer.alloc(fillBytes / 2, `${i}-${half}`), mayRun: false }));

    /** Asks for a sign the whole time. Gives how many came before `work` was done. */
    const signsDuring = async (work: Promise<unknown>): Promise<number> => {
      let isDone = false;
      const done = work.finally(() => (isDone = true));
      let signs = 0;
      for (; !isDone; signs += 1) await m.line.list('results');
      await done;
      return signs;
    };
    let next = 0;
    const four = Array.from({ length: 4 }, async () => {
      while (next < requests) expect(await m.line.fill('shop', filesOf(next++))).toEqual([]);
    });
    // Four are on their way at once, so a sign waits for no more than those.
    expect(await signsDuring(Promise.all(four))).toBeGreaterThan(requests / 8);

    let answers: WalkEntry[][] = [];
    expect(await signsDuring(answersOf(m.line, 'shop').then((all) => (answers = all)))).toBeGreaterThanOrEqual(3);
    const files = answers.flat().filter((one) => one.kind === 'file');
    expect(files).toHaveLength(2 * requests);
    expect(files.reduce((sum, one) => sum + one.bytes, 0)).toBe(200 * MB);
    for (const one of files.slice(0, 5)) expect(one.digest).toBe(sha256(fs.readFileSync(m.at('shop', one.path))));
    expect(m.line.ended).toBeNull();
  });
});
