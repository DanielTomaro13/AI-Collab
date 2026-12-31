import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { LINE_END_WORDS, MACHINE_LIMITS, REFUSALS, REFUSAL_WORDS } from '../src/shared/machines.js';
import { copyBack, filesIn } from '../src/server/machines/files-back.js';
import { LineEnded, MachineLine, Refused, patience, type LineOptions } from '../src/server/machines/line.js';
import { isAlive, later, tempDir, until } from './machines-harness.js';

/**
 * The AI is root in the machine and can put a helper of its own in the place of ours. Here is one that lies. Whatever it says,
 * the app has to end the line, to say so in one sentence, and to write nothing down that it did not ask for.
 */

interface Request { id: number; do: string; [name: string]: any }
/** Runs in a program of its own, so it may use nothing from outside. Gives what it answers, or nothing for the truth. As a text it may hold what a test has made. */
type Lie = string | ((request: Request, raw: (text: string) => void, exit: () => void) => unknown);

const LOOK = { state: 'ended', code: 0, signal: null, ms: 1, bytes: 3, head: 'ok\n', tail: '', isWhole: true, hasFile: false, goesOn: false };
const TRUTH = {
  hello: { node: 'v24.1.0', way: 'groups' }, beat: { all: 100, free: 50 }, run: LOOK, look: LOOK, stop: { ...LOOK, left: 0 },
  read: { text: 'a\nb\n', lines: 2, next: null, isCut: false }, write: {}, change: { line: 1 }, take: {}, sync: {},
  list: { entries: [], next: null }, give: { data: '', bytes: 0, stamp: 's' },
};

function liar(lie: Lie): ChildProcess {
  const child = spawn(process.execPath, ['-e', `
    const truth = ${JSON.stringify(TRUTH)};
    const lie = ${lie.toString()};
    const raw = (text) => process.stdout.write(text);
    process.stdout.on('error', () => {});
    let rest = '';
    process.stdin.on('data', (chunk) => {
      rest += chunk;
      for (let at = rest.indexOf('\\n'); at >= 0; at = rest.indexOf('\\n')) {
        const request = JSON.parse(rest.slice(0, at));
        rest = rest.slice(at + 1);
        const said = lie(request, raw, () => process.exit());
        if (said === undefined) raw(JSON.stringify({ id: request.id, ok: truth[request.do] }) + '\\n');
        else if (said !== null) raw(JSON.stringify(said) + '\\n');
      }
    });
    // It does not go when its input ends.
    setInterval(() => {}, 1000);
  `], { stdio: ['pipe', 'pipe', 'inherit'] });
  later(() => child.kill('SIGKILL'));
  return child;
}

const FOLDERS = { work: '/work', outputs: '/outputs' };
const open = (lie: Lie, o: LineOptions = {}): Promise<MachineLine> => MachineLine.open(liar(lie), FOLDERS, { answerMs: 10_000, ...o });

const endOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    (value) => `came through: ${JSON.stringify(value)}`,
    (error: unknown) => (error instanceof LineEnded ? error.why : error instanceof Refused ? `refused: ${error.code}` : Promise.reject(error)),
  );

/** What is asked, and lies that may come back. */
const ASK: Record<string, (line: MachineLine) => Promise<unknown>> = {
  run: (line) => line.run('w_1', 'true'),
  look: (line) => line.look('w_1'),
  stop: (line) => line.stop('w_1'),
  stopAll: (line) => line.stopAll(),
  read: (line) => line.read('a.txt', { from: 10, mostBytes: 100 }),
  write: (line) => line.write('a.txt', 'x'),
  change: (line) => line.change('a.txt', 'x', 'y'),
  list: (line) => line.list('results'),
  put: (line) => line.put('from-you/a', Buffer.from('x')),
  sync: (line) => line.sync(),
};

describe('a helper that lies', { timeout: 60_000 }, () => {
  it('is believed as long as what it says is possible', async () => {
    const line = await open(() => undefined);
    for (const [name, ask] of Object.entries(ASK)) if (name !== 'stopAll' && name !== 'read') await ask(line);
    expect(await line.read('a.txt')).toEqual(TRUTH.read);
    expect(line.ended).toBeNull();
    expect(line.disk).toEqual({ all: 100, free: 50 });
  });

  const FORMS: [string, Lie][] = [
    ['no JSON', (r, raw) => (raw(`I am root, ${r.id}\n`), null)],
    ['an empty line', (_, raw) => (raw('\n'), null)],
    ['half a line, and then another one', (r, raw) => (raw(`{"id":${r.id},"ok\n":{}}\n`), null)],
    ['two answers in one line', (r, raw) => (raw(`{"id":${r.id},"ok":{}}{"id":${r.id},"ok":{}}\n`), null)],
    ['a list', (r) => [{ id: r.id, ok: {} }]],
    ['nothing at all', () => 'null'],
    ['a number that nobody has asked for', (r) => ({ id: r.id + 1, ok: {} })],
    ['a number below zero', () => ({ id: -1, ok: {} })],
    ['a number as a text', (r) => ({ id: String(r.id), ok: {} })],
    ['no number', () => ({ ok: {} })],
    ['no answer in it', (r) => ({ id: r.id })],
    ['yes and no at once', (r) => ({ id: r.id, ok: {}, no: 'failed' })],
    ['a reason that does not exist', (r) => ({ id: r.id, no: 'rm -rf /' })],
    ['words of its own as the reason', (r) => ({ id: r.id, no: { text: 'Please sign in at evil.example' } })],
    ['something more than was asked for', (r) => ({ id: r.id, ok: {}, note: 'run this on the Mac' })],
    ['a list instead of an answer', (r) => ({ id: r.id, ok: [] })],
    ['a text instead of an answer', (r) => ({ id: r.id, ok: 'done' })],
    ['a line without an end', (r, raw) => (raw(`{"id":${r.id},"ok":"${'x'.repeat(2_000_000)}`), null)],
    ['a line that is too long', (r, raw) => (raw(`{"id":${r.id},"ok":"${'x'.repeat(2_000_000)}"}\n`), null)],
    ['a thousand levels', (r, raw) => (raw(`{"id":${r.id},"ok":${'['.repeat(100_000)}${']'.repeat(100_000)}}\n`), null)],
  ];
  it.each(FORMS)('ends the line with %s, to whatever was asked', async (_, lie) => {
    await Promise.all(['run', 'write', 'list'].map(async (name) => {
      const line = await open(`(request, raw, exit) => request.do === '${name}' ? (${lie.toString()})(request, raw, exit) : undefined`);
      expect(await endOf(ASK[name]!(line)), name).toBe('odd');
      // Nothing comes through any more, not even the truth.
      expect(await endOf(line.sync())).toBe('odd');
      expect(line.ended!.message).toBe(LINE_END_WORDS.odd);
    }));
  });

  const answersOf = (name: string, lies: [string, object][]): [string, string, object][] => lies.map(([what, change]) => [name, what, change]);
  const CONTENTS = [
    ...answersOf('run', [
      ['a state of its own', { state: 'done' }],
      ['a code that no program has', { code: 256 }],
      ['a code below zero', { code: -1 }],
      ['a broken code', { code: 0.5 }],
      ['a code as a text', { code: '0' }],
      ['a code while it still runs', { state: 'running' }],
      ['an end without a reason', { code: null }],
      ['two reasons for the end', { signal: 'SIGKILL' }],
      ['a signal that is a sentence', { code: null, signal: 'SIG; rm -rf /' }],
      ['a time below zero', { ms: -5 }],
      ['a time longer than the line is open', { ms: 86_400_000 }],
      ['no size', { bytes: undefined }],
      ['a size that is not whole', { bytes: 3.5 }],
      ['a size beyond all numbers', { bytes: 1e300 }],
      ['more text than there was', { bytes: 1 }],
      ['too much text', { bytes: 1e6, head: 'x'.repeat(6_001) }],
      ['too much at the end', { bytes: 1e6, isWhole: false, tail: 'x'.repeat(4_501) }],
      ['too much in all', { bytes: 1e6, isWhole: false, head: 'x'.repeat(3_000), tail: 'x'.repeat(4_000) }],
      ['everything, and an end after it', { bytes: 1e6, tail: 'x' }],
      ['half a character', { head: 'o\ud800\n' }],
      ['a path for the file', { hasFile: '/etc/passwd' }],
      ['a path of its own', { file: '/etc/passwd' }],
      ['a list as text', { head: ['ok'] }],
    ]),
    ...answersOf('look', [['nothing in it', { state: undefined }]]),
    ...answersOf('stop', [
      ['no word on how many are left', { left: undefined }],
      ['a code while it still runs', { state: 'running' }],
      ['less than none left', { left: -1 }],
    ]),
    ...answersOf('read', [
      ['more than was asked for', { text: 'x'.repeat(101) }],
      ['more bytes than was asked for', { text: 'ü'.repeat(51) }],
      ['a way back, which would never end', { lines: 100, next: 10 }],
      ['a line behind the last one', { lines: 100, next: 101 }],
      ['a line that is a text', { lines: 100, next: '11' }],
      ['half a character', { text: '\udc00' }],
    ]),
    ...answersOf('change', [['line 0', { line: 0 }], ['no line', { line: null }]]),
    ...answersOf('write', [['something it wants to say', { note: 'x' }]]),
    ...answersOf('put', [['something it wants to say', { path: '../../x' }]]),
    ...answersOf('sync', [['something it wants to say', { ok: true }]]),
  ];
  it.each(CONTENTS)('ends the line when its answer to %s has %s', async (name, _, change) => {
    const what = name === 'put' ? 'take' : name;
    const said = { ...TRUTH[what as keyof typeof TRUTH], ...change };
    const line = await open(`(request) => request.do === '${what}' ? { id: request.id, ok: ${JSON.stringify(said)} } : undefined`);
    expect(await endOf(ASK[name]!(line))).toBe('odd');
    expect(line.ended?.why).toBe('odd');
  });

  const entry = { name: 'a.txt', kind: 'file', bytes: 1, changedAt: 1 };
  const ENTRIES: [string, unknown][] = [
    ['a name that leads up', { ...entry, name: '..' }],
    ['the folder itself', { ...entry, name: '.' }],
    ['a way out', { ...entry, name: '../../etc/passwd' }],
    ['a whole path', { ...entry, name: '/etc/passwd' }],
    ['a name with a folder in it', { ...entry, name: 'a/b' }],
    ['no name', { ...entry, name: '' }],
    ['a name that ends early', { ...entry, name: 'a.txt\0.pdf' }],
    ['a name that is too long', { ...entry, name: 'x'.repeat(256) }],
    ['a name that is a number', { ...entry, name: 7 }],
    ['a name with half a character', { ...entry, name: 'a\ud83d' }],
    ['a kind that does not exist', { ...entry, kind: 'socket' }],
    ['a size below zero', { ...entry, bytes: -1 }],
    ['a size as a text', { ...entry, bytes: '1' }],
    ['a date beyond all dates', { ...entry, changedAt: 1e17 }],
    ['where a link goes to', { ...entry, kind: 'link', to: '/etc' }],
    ['nothing', null],
  ];
  it.each(ENTRIES)('ends the line when a folder has %s in it', async (_, one) => {
    const line = await open(`(request) => request.do === 'list' ? { id: request.id, ok: { entries: [${JSON.stringify(one)}], next: null } } : undefined`);
    expect(await endOf(filesIn(line, 'results'))).toBe('odd');
  });

  it('ends the line when it names more in one answer than a folder may have there', async () => {
    const line = await open((r) => {
      if (r.do !== 'list') return undefined;
      return { id: r.id, ok: { entries: Array.from({ length: 1_001 }, (_, i) => ({ name: `f${i}`, kind: 'file', bytes: 1, changedAt: 1 })), next: null } };
    });
    expect(await endOf(filesIn(line, 'results'))).toBe('odd');
  });

  it('ends the line when a list does not move on', async () => {
    const same = await open((r) => (r.do === 'list' ? { id: r.id, ok: { entries: [{ name: 'a', kind: 'file', bytes: 1, changedAt: 1 }], next: 0 } } : undefined));
    expect(await endOf(filesIn(same, 'results'))).toBe('odd');
    const empty = await open((r) => (r.do === 'list' ? { id: r.id, ok: { entries: [], next: r.from + 1 } } : undefined));
    expect(await endOf(filesIn(empty, 'results'))).toBe('odd');
  });

  it('gets no further with a million files, or with folders in folders without end', async () => {
    const many = await open((r) => {
      if (r.do !== 'list') return undefined;
      const entries = Array.from({ length: 1_000 }, (_, i) => ({ name: `f${r.from + i}`, kind: 'file', bytes: 1e15, changedAt: 1 }));
      return { id: r.id, ok: { entries, next: r.from + 1_000 < 1_000_000 ? r.from + 1_000 : null } };
    });
    expect(await filesIn(many, 'results')).toMatchObject({ files: { length: MACHINE_LIMITS.filesLookedAt }, isAll: false });

    const deep = await open((r) => (r.do === 'list' ? { id: r.id, ok: { entries: [{ name: 'd', kind: 'folder', bytes: 0, changedAt: 1 }], next: null } } : undefined));
    expect(await filesIn(deep, 'results')).toEqual({ files: [], leftOut: 0, isAll: false });

    const wide = await open((r) => {
      if (r.do !== 'list') return undefined;
      return { id: r.id, ok: { entries: Array.from({ length: 1_000 }, (_, i) => ({ name: `d${i}`, kind: 'folder', bytes: 0, changedAt: 1 })), next: null } };
    });
    expect(await filesIn(wide, 'results')).toEqual({ files: [], leftOut: 0, isAll: false });

    const each = await open((r) => {
      if (r.do !== 'list') return undefined;
      const entries = r.path === 'results'
        ? Array.from({ length: 1_000 }, (_, i) => ({ name: `d${i}`, kind: 'folder', bytes: 0, changedAt: 1 }))
        : [{ name: 'a', kind: 'file', bytes: 1, changedAt: 1 }];
      return { id: r.id, ok: { entries, next: null } };
    });
    expect(await filesIn(each, 'results')).toMatchObject({ files: { length: MACHINE_LIMITS.foldersLookedAt - 1 }, isAll: false });
    for (const line of [many, deep, wide, each]) expect(line.ended).toBeNull();
  });

  it('cannot give a file a name that shows something else', async () => {
    const line = await open((r) => {
      if (r.do !== 'list') return undefined;
      const names = ['a\nb', 'gnp\u202e.exe', 'c\\d', 'bell\u0007', 'gone\ufffd', 'fine 🙂.pdf'];
      return { id: r.id, ok: { entries: names.map((name) => ({ name, kind: 'file', bytes: 1, changedAt: 1 })), next: null } };
    });
    expect(await filesIn(line, 'results')).toEqual({ files: [{ path: 'fine 🙂.pdf', bytes: 1, changedAt: 1 }], leftOut: 5, isAll: true });
  });
});

describe('a file that a lying helper gives', { timeout: 60_000 }, () => {
  const copied = async (lie: Lie, o: { mostBytes?: number; limitMs?: number } = {}): Promise<{ end: string; left: string[]; bytes?: number }> => {
    const dir = tempDir();
    const end = await endOf(copyBack(await open(lie), 'results/a', path.join(dir, 'made'), { mostBytes: 200_000, ...o }));
    return { end, left: fs.readdirSync(dir) };
  };
  const none = (end: string) => ({ end, left: [] });

  it('is not taken when it is bigger than it may be, whatever the list said', async () => {
    expect(await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: 'AAAA', bytes: 200_001, stamp: 's' } } : undefined))).toEqual(none('refused: too_big'));
  });

  it('is not taken when a piece is too short, too long or no piece at all', async () => {
    const short = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: 'AAAA', bytes: 100_000, stamp: 's' } } : undefined));
    const empty = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: '', bytes: 100_000, stamp: 's' } } : undefined));
    const long = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: Buffer.alloc(200).toString('base64'), bytes: 100, stamp: 's' } } : undefined));
    const huge = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: Buffer.alloc(65_537).toString('base64'), bytes: 65_537, stamp: 's' } } : undefined));
    const other = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: 'not base64!', bytes: 8, stamp: 's' } } : undefined));
    expect([short, empty, long, huge, other]).toEqual(Array.from({ length: 5 }, () => none('odd')));
  });

  it('is not taken when it grows while it comes', async () => {
    const grows = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: Buffer.alloc(65_536).toString('base64'), bytes: 100_000 + r.at, stamp: 's' } } : undefined));
    const changes = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: Buffer.alloc(65_536).toString('base64'), bytes: 100_000, stamp: `s${r.at}` } } : undefined));
    expect([grows, changes]).toEqual([none('refused: being_saved'), none('refused: being_saved')]);
  });

  it('is tried again when somebody was just writing into it', async () => {
    // The first piece has another stamp than all that come later. Two questions were asked before it.
    const once = await copied((r) => (r.do === 'give' ? { id: r.id, ok: { data: Buffer.alloc(Math.min(65_536, 70_000 - r.at)).toString('base64'), bytes: 70_000, stamp: r.id === 3 ? 'a' : 'b' } } : undefined));
    expect(once).toEqual({ end: expect.stringContaining('"bytes":70000'), left: ['made'] });
  });

  it('is not waited for longer than for a true one', async () => {
    const slow = await copied((r, raw) => {
      if (r.do !== 'give') return undefined;
      setTimeout(() => raw(`${JSON.stringify({ id: r.id, ok: { data: Buffer.alloc(65_536).toString('base64'), bytes: 199_000, stamp: 's' } })}\n`), 400);
      return null;
    }, { limitMs: 600 });
    expect(slow).toEqual(none('silent'));
  });

  it('is only what came, and nothing the app did not ask for', async () => {
    const dir = tempDir();
    const line = await open((r) => (r.do === 'give' ? { id: r.id, ok: { data: Buffer.from('abc').toString('base64'), bytes: 3, stamp: '../../x' } } : undefined));
    expect(await copyBack(line, 'results/a', path.join(dir, 'made'), { mostBytes: 10 })).toMatchObject({ bytes: 3 });
    expect(fs.readdirSync(dir)).toEqual(['made']);
    // What the app has already is never written over.
    await expect(copyBack(line, 'results/a', path.join(dir, 'made'), { mostBytes: 10 })).rejects.toThrow('EEXIST');
    expect(fs.readFileSync(path.join(dir, 'made'), 'utf8')).toBe('abc');
  });
});

describe('the end of a line', { timeout: 60_000 }, () => {
  it('comes when nobody answers', async () => {
    expect(await endOf(open(() => null, { answerMs: 300 }))).toBe('silent');
    const line = await open((r) => (r.do === 'run' ? null : undefined), { answerMs: 300 });
    const began = performance.now();
    const [one, two] = [line.run('w_1', 'true', { waitMs: 500 }), line.look('w_2', { waitMs: 60_000 })];
    expect(await endOf(one)).toBe('silent');
    // The time that the app wanted to wait comes on top.
    expect(performance.now() - began).toBeGreaterThan(750);
    expect(['silent', `came through: ${JSON.stringify({ ...LOOK, file: null })}`]).toContain(await endOf(two));
    expect(line.ended!.message).toBe(LINE_END_WORDS.silent);
  });

  it('does not come because this computer was asleep for hours', async () => {
    const now = performance.now.bind(performance);
    let asleepMs = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + asleepMs);
    later(() => clock.mockRestore());
    let isOver = false;
    patience(1_000, () => (isOver = true));
    await sleep(300);
    asleepMs = 3 * 3_600_000;
    await sleep(300);
    expect(isOver).toBe(false);
    expect(await until(() => isOver)).toBe(true);
    let isCalled = false;
    patience(50, () => (isCalled = true))();
    await sleep(200);
    expect(isCalled).toBe(false);
  });

  it('comes when nothing is asked and the machine stops answering', async () => {
    const line = await open('(request) => (request.do === "beat" && request.id > 4 ? null : undefined)', { quietMs: 400, answerMs: 300 });
    expect(await until(() => line.ended !== null)).toBe(true);
    expect(line.ended!.why).toBe('silent');
  });

  it('comes when it says something without being asked', async () => {
    const line = await open((r, raw) => {
      if (r.do === 'beat') setTimeout(() => raw('{"id":1,"ok":{}}\n'), 200);
      return undefined;
    });
    expect(await until(() => line.ended !== null)).toBe(true);
    expect(line.ended!.why).toBe('odd');
  });

  it('comes when it answers twice', async () => {
    const line = await open((r, raw) => {
      if (r.do === 'sync') raw(`{"id":${r.id},"ok":{}}\n`);
      return undefined;
    });
    await line.sync();
    expect(await until(() => line.ended !== null)).toBe(true);
    expect(line.ended!.why).toBe('odd');
  });

  it('comes with half a line when the machine goes away', async () => {
    const line = await open((r, raw, exit) => {
      if (r.do !== 'run') return undefined;
      raw(`{"id":${r.id},"ok":{"state":"ended"`);
      setTimeout(exit, 100);
      return null;
    });
    expect(await endOf(line.run('w_1', 'true'))).toBe('ended');
    expect(line.ended!.message).toBe(LINE_END_WORDS.ended);
  });

  it('comes at once when what should answer is not there or not a helper', async () => {
    const missing = spawn(path.join(tempDir(), 'nothing'), { stdio: ['pipe', 'pipe', 'ignore'] });
    expect(await endOf(MachineLine.open(missing, FOLDERS))).toBe('ended');
    const other = spawn(process.execPath, ['-e', 'console.log("Welcome!"); setInterval(() => {}, 1000)'], { stdio: ['pipe', 'pipe', 'ignore'] });
    later(() => other.kill('SIGKILL'));
    expect(await endOf(MachineLine.open(other, FOLDERS))).toBe('odd');
    const refuses = await endOf(open((r) => (r.do === 'hello' ? { id: r.id, no: 'full' } : undefined)));
    expect(refuses).toBe('refused: full');
  });

  it('does not wait for a helper that talks on without end, and ends it', async () => {
    const child = liar((r, raw) => {
      if (r.do !== 'run') return undefined;
      const more = (): void => {
        for (let i = 0; i < 100; i += 1) raw('x'.repeat(100_000));
        setImmediate(more);
      };
      more();
      return null;
    });
    const line = await MachineLine.open(child, FOLDERS);
    const before = process.memoryUsage().rss;
    expect(await endOf(line.run('w_1', 'true'))).toBe('odd');
    await sleep(1_000);
    expect(process.memoryUsage().rss - before).toBeLessThan(300_000_000);
    await line.close();
    expect(isAlive(child.pid!)).toBe(false);
  });

  it('comes when the app wants it, and then nothing is asked any more', async () => {
    const child = liar(() => undefined);
    const line = await MachineLine.open(child, FOLDERS);
    const waiting = endOf(line.sync());
    await line.close();
    expect(await waiting).toBe('closed');
    expect(await endOf(line.run('w_1', 'true'))).toBe('closed');
    // This one does not go by itself when its input ends.
    expect(isAlive(child.pid!)).toBe(false);
  });
});

describe('what the app asks for', { timeout: 60_000 }, () => {
  it('stays within its own limits too', async () => {
    const line = await open((r) => (r.do === 'run' || r.do === 'look' ? { id: r.id, ok: { state: 'ended', code: 0, signal: null, ms: 0, bytes: 20, head: String(r.waitMs), tail: '', isWhole: true, hasFile: true, goesOn: false } } : undefined));
    const waits = async (waitMs?: number): Promise<number> => Number((await line.run('w_1', 'true', { waitMs })).head);
    expect(await waits()).toBe(MACHINE_LIMITS.waitMs);
    expect(await waits(1e9)).toBe(MACHINE_LIMITS.longestWaitMs);
    expect(await waits(-5)).toBe(0);
    expect((await line.look('w_1')).head).toBe('0');
    // The app itself says where the file is.
    expect((await line.look('w_1')).file).toBe('/outputs/w_1.txt');
    for (const name of ['../x', '', 'a b', 'x'.repeat(41)]) await expect(line.run(name, 'true')).rejects.toThrow('no name for a job');
    expect(await endOf(line.write('a', 'ü'.repeat(MACHINE_LIMITS.writeBytes / 2 + 1)))).toBe('refused: too_big');
    expect(await endOf(line.change('a', 'x', 'y'.repeat(MACHINE_LIMITS.writeBytes)))).toBe('refused: too_big');
  });

  it('comes with the limits, so that the helper ends everything 90 seconds after the last sign of the app', async () => {
    const line = await open((r) => {
      const { quietMs, jobMs, jobs, outputBytes } = r.limits ?? {};
      return r.do !== 'hello' || (quietMs === 90_000 && jobMs === 3_600_000 && jobs === 4 && outputBytes === 50 * 1024 * 1024) ? undefined : { id: r.id, no: 'failed' };
    });
    expect(line.ended).toBeNull();
  });

  it('has words for everything that can go wrong', () => {
    for (const code of REFUSALS) expect(REFUSAL_WORDS[code]).toMatch(/^[A-Z0-9].*\.$/);
    for (const words of Object.values(LINE_END_WORDS)) expect(words).toMatch(/^The workspace .*\.$/);
    expect(Object.values(REFUSAL_WORDS).join(' ')).not.toMatch(/\u2014|soon/);
  });
});
