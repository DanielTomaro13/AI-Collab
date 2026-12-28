import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import { inParallel } from '../src/server/changes/parallel.js';
import { foldersToMake, hasSpace, swapFiles, takeBack } from '../src/server/changes/swap.js';
import type { SwapJob, SwapProblem, SwapStep } from '../src/server/changes/types.js';
import type { ChildTask } from './swap-child.js';

let root = '';
let folder = '';

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-swap-')));
  folder = path.join(root, 'shop');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const long = (name: string): string => `${name} \u00e4\u{1f600}\r\n`.repeat(300);

/** One of each kind, in folders that are there and in new ones. */
const STEPS: SwapStep[] = [
  { path: 'src/cart.js', before: long('cart'), after: long('CART'), mode: 0o644 },
  { path: 'run.sh', before: 'echo 1\n', after: 'echo 2\n', mode: 0o755 },
  { path: 'old/page.html', before: long('page'), after: null, mode: 0o600 },
  { path: 'src/new.js', before: null, after: long('new'), mode: null },
  { path: 'new/deep/x.js', before: null, after: long('x'), mode: null },
  { path: 'new/empty.js', before: null, after: '', mode: null },
];
/** Other files of the folder, one of them exactly as a change of another set wants it. */
const OTHERS: Record<string, string> = { 'src/other.js': 'mine\n', 'price.js': 'tax=2\n', '.env': 'A=1\n', 'src/.ai-collab-other-0.tmp': 'x' };

const jobFor = (extra: Partial<SwapJob> = {}): SwapJob => ({
  folder, setId: 's1-x', direction: 'apply', steps: STEPS, madeFolders: ['new', 'new/deep'], plainDisk: false, ...extra,
});

function put(name: string, text: string, mode = 0o644): void {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

/** The folder with one side of all steps in it. */
function setUp(side: 'before' | 'after', steps: readonly SwapStep[] = STEPS): void {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(path.join(folder, 'old'), { recursive: true });
  for (const step of steps) if (step[side] !== null) put(step.path, step[side], step.mode ?? 0o644);
  for (const [name, text] of Object.entries(OTHERS)) put(name, text);
}

/** Every folder and file with its text and its permissions. */
function tree(dir = folder): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of (fs.readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const stat = fs.lstatSync(path.join(dir, name));
    result[name] = stat.isFile() ? `${(stat.mode & 0o777).toString(8)} ${fs.readFileSync(path.join(dir, name), 'utf8')}` : 'folder';
  }
  return result;
}
/** Changes as soon as somebody writes to one of the other files, or replaces it. */
const others = (): string[] =>
  Object.keys(OTHERS).map((name) => {
    const stat = fs.lstatSync(path.join(folder, name), { bigint: true });
    return `${stat.ino} ${stat.mtimeNs} ${stat.ctimeNs}`;
  });

const never = (): void => {
  throw new Error('This disk has hard links.');
};
async function problemOf(swapping: Promise<unknown>): Promise<Pick<SwapProblem, 'files' | 'putBack'>> {
  const error = await swapping.then(() => null, (err: SwapProblem) => err);
  expect(error).toBeInstanceOf(Error);
  return { files: error!.files, putBack: error!.putBack };
}
function withoutHardLinks(): void {
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw Object.assign(new Error('No hard links here.'), { code: 'ENOTSUP' });
  });
}

describe('writing a set to the project folder', () => {
  it('writes every file, leaves all others alone, and gives the same folder back', async () => {
    setUp('before');
    const [start, untouched] = [tree(), others()];
    const job = jobFor({ madeFolders: await foldersToMake(jobFor()) });
    expect(job.madeFolders).toEqual(['new', 'new/deep']);
    // The app itself keeps its files from other users. That must not reach the project.
    const umask = process.umask(0o077);
    try {
      await swapFiles(job, never);
    } finally {
      process.umask(umask);
    }
    expect(others()).toEqual(untouched);
    const applied = tree();
    expect(Object.keys(applied).filter((name) => name.includes('s1-x'))).toEqual([]);
    expect(applied['src/cart.js']).toBe(`644 ${long('CART')}`);
    expect(applied['run.sh']).toBe('755 echo 2\n');
    expect(applied['new/empty.js']).toBe('644 ');
    expect(applied['old/page.html']).toBeUndefined();
    expect(applied['old']).toBe('folder');
    expect(fs.statSync(path.join(folder, 'new/deep')).mode & 0o777).toBe(0o755);

    const back = { ...job, direction: 'undo' as const };
    expect(await foldersToMake(back)).toEqual([]);
    await swapFiles(back, never);
    expect(tree()).toEqual(start);
    expect(others()).toEqual(untouched);
  });

  it('keeps permissions that were changed on the Mac meanwhile', async () => {
    setUp('before');
    fs.chmodSync(path.join(folder, 'src/cart.js'), 0o444);
    await swapFiles(jobFor(), never);
    expect(tree()['src/cart.js']).toBe(`444 ${long('CART')}`);
  });

  it('makes folders again that are needed for an undo', async () => {
    setUp('before');
    await swapFiles(jobFor(), never);
    fs.rmdirSync(path.join(folder, 'old'));
    const back = jobFor({ direction: 'undo' });
    const made = await foldersToMake(back);
    expect(made).toEqual(['old']);
    await swapFiles({ ...back, madeFolders: ['new', 'new/deep', ...made] }, never);
    expect(tree()['old/page.html']).toBe(`600 ${long('page')}`);
    expect(tree()['new']).toBeUndefined();
  });

  it('keeps a new folder in which there is something else', async () => {
    setUp('before');
    await swapFiles(jobFor(), never);
    put('new/deep/mine.txt', 'mine');
    await swapFiles(jobFor({ direction: 'undo' }), never);
    expect(Object.keys(tree()).filter((name) => name.startsWith('new'))).toEqual(['new', 'new/deep', 'new/deep/mine.txt']);
  });

  it('replaces two names of one file, each with its own text', async () => {
    fs.mkdirSync(folder);
    put('a.txt', 'x\n');
    fs.linkSync(path.join(folder, 'a.txt'), path.join(folder, 'b.txt'));
    const steps = [
      { path: 'a.txt', before: 'x\n', after: 'a\n', mode: 0o644 },
      { path: 'b.txt', before: 'x\n', after: 'b\n', mode: 0o644 },
    ];
    await swapFiles(jobFor({ steps, madeFolders: [] }), never);
    expect(tree()).toEqual({ 'a.txt': '644 a\n', 'b.txt': '644 b\n' });
  });

  it('writes nothing at all when one file is not as expected, and names all of them', async () => {
    const cases: Array<[string, () => void, string]> = [
      ['src/cart.js', () => fs.appendFileSync(path.join(folder, 'src/cart.js'), 'late\n'), 'changed_since'],
      ['src/cart.js', () => fs.rmSync(path.join(folder, 'src/cart.js')), 'gone'],
      ['src/new.js', () => put('src/new.js', 'mine\n'), 'already_there'],
      ['new/deep/x.js', () => put('new/deep', 'a file\n'), 'not_a_file'],
      ['run.sh', () => {
        fs.renameSync(path.join(folder, 'run.sh'), path.join(root, 'run.sh'));
        fs.symlinkSync(path.join(root, 'run.sh'), path.join(folder, 'run.sh'));
      }, 'link'],
      ['old/page.html', () => {
        fs.renameSync(path.join(folder, 'old'), path.join(root, 'old'));
        fs.symlinkSync(path.join(root, 'old'), path.join(folder, 'old'));
      }, 'link'],
    ];
    for (const [name, change, why] of cases) {
      setUp('before');
      change();
      const before = tree();
      expect(await problemOf(swapFiles(jobFor(), never)), name).toEqual({ files: [{ path: name, why }], putBack: true });
      expect(tree(), name).toEqual(before);
      for (const left of ['run.sh', 'old']) fs.rmSync(path.join(root, left), { recursive: true, force: true });
    }
    setUp('before');
    put('src/cart.js', 'mine\n');
    put('src/new.js', 'mine\n');
    expect((await problemOf(swapFiles(jobFor(), never))).files.map((f) => f.path)).toEqual(['src/cart.js', 'src/new.js']);
  });

  it('puts everything back when a file changes in the middle, and leaves that file as it is now', async () => {
    setUp('before');
    const before = tree();
    // The owner saves after the new texts were written and before the files are exchanged.
    const { mkdir } = fsp;
    vi.spyOn(fsp, 'mkdir').mockImplementationOnce(async (...args) => {
      put('run.sh', 'echo mine\n', 0o755);
      return mkdir(...args);
    });
    expect(await problemOf(swapFiles(jobFor(), never))).toEqual({ files: [{ path: 'run.sh', why: 'changed_since' }], putBack: true });
    expect(tree()).toEqual({ ...before, 'run.sh': '755 echo mine\n' });

    setUp('before');
    const { renameSync } = fs;
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      renameSync(from, to);
      put('run.sh', 'echo mine\n', 0o755);
      put('src/new.js', 'mine\n');
    });
    expect(await problemOf(swapFiles(jobFor(), never))).toEqual({
      files: [{ path: 'run.sh', why: 'changed_since' }, { path: 'src/new.js', why: 'changed_since' }],
      putBack: true,
    });
    expect(tree()).toEqual({ ...before, 'run.sh': '755 echo mine\n', 'src/new.js': '644 mine\n' });
  });

  it('never replaces a file that appears under the name of a new one', async () => {
    setUp('before');
    const before = tree();
    const { linkSync } = fs;
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((from, to) => {
      put('src/new.js', 'mine\n');
      linkSync(from, to);
    });
    expect(await problemOf(swapFiles(jobFor(), never))).toEqual({ files: [{ path: 'src/new.js', why: 'already_there' }], putBack: true });
    expect(tree()).toEqual({ ...before, 'src/new.js': '644 mine\n' });
  });

  it('puts everything back when the disk is full or a folder cannot be written', async () => {
    const full = () => Object.assign(new Error('full'), { code: 'ENOSPC' });
    const failures: Array<[string, () => void, number]> = [
      ['a text', () => {
        const { open } = fsp;
        vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
          if (flags === 'wx' && String(file).includes('-3.tmp')) throw full();
          return open(file, flags, mode);
        });
      }, 0],
      ['an exchange', () => void vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('closed'), { code: 'EACCES' });
      }), 1],
    ];
    for (const [name, fail, files] of failures) {
      setUp('before');
      const before = tree();
      fail();
      const problem = await problemOf(swapFiles(jobFor(), never));
      expect(problem.putBack, name).toBe(true);
      expect(problem.files, name).toHaveLength(files);
      expect(tree(), name).toEqual(before);
      vi.restoreAllMocks();
    }
  });

  it('says so when putting back does not work either, and a later try does it', async () => {
    setUp('before');
    const before = tree();
    vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
      // The disk is pulled out in the middle.
      fs.renameSync(folder, `${folder}-gone`);
      throw Object.assign(new Error('gone'), { code: 'EIO' });
    });
    expect(await problemOf(swapFiles(jobFor(), never))).toMatchObject({ putBack: false });
    await expect(takeBack(jobFor())).rejects.toThrow('cannot be reached');
    fs.renameSync(`${folder}-gone`, folder);
    expect(tree()).not.toEqual(before);
    expect(await takeBack(jobFor())).toEqual([]);
    expect(tree()).toEqual(before);
  });

  it('knows whether old and new texts fit on the disk', async () => {
    setUp('before');
    expect(await hasSpace(jobFor())).toBe(true);
    const real = await fsp.statfs(folder);
    vi.spyOn(fsp, 'statfs').mockResolvedValue({ ...real, bsize: 4096, bavail: 5 } as fs.StatsFs);
    expect(await hasSpace(jobFor())).toBe(false);
    expect(await hasSpace(jobFor({ steps: [STEPS[1]!] }))).toBe(true);
  });

  it('writes 300 files without keeping the rest of the app waiting', async () => {
    const steps = Array.from({ length: 300 }, (_, i): SwapStep => ({ path: `d${i % 20}/f${i}.js`, before: long('a'), after: long('b'), mode: 0o644 }));
    setUp('before', steps);
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    await swapFiles(jobFor({ steps, madeFolders: [] }), never);
    clearInterval(timer);
    expect(longest).toBeLessThan(2000);
    expect(fs.readFileSync(path.join(folder, 'd19/f299.js'), 'utf8')).toBe(long('b'));
  }, 60_000);
});

describe('a disk without hard links', () => {
  beforeEach(withoutHardLinks);

  it('is noted once before the first new file is written there', async () => {
    setUp('before');
    const start = tree();
    const seen: string[][] = [];
    const save = () => void seen.push(Object.keys(tree()).filter((name) => name.endsWith('.js') && name.includes('new')));
    await swapFiles(jobFor(), save);
    expect(seen).toEqual([[]]);
    expect(tree()['src/new.js']).toBe(`644 ${long('new')}`);
    expect(Object.keys(tree()).filter((name) => name.includes('s1-x'))).toEqual([]);
    await swapFiles(jobFor({ direction: 'undo', plainDisk: true }), never);
    expect(tree()).toEqual(start);
  });

  it('is left as it was when that cannot be noted, or a new file cannot be written', async () => {
    setUp('before');
    const start = tree();
    const { writeFileSync } = fs;
    const failing = [
      never,
      () => void vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((fd, text) => {
        writeFileSync(fd, String(text).slice(0, 7));
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      }),
    ];
    for (const save of failing) {
      expect(await problemOf(swapFiles(jobFor(), save))).toEqual({ files: [], putBack: true });
      expect(tree()).toEqual(start);
    }
  });

  it('removes the beginning of a new file, and no file that says something else', async () => {
    setUp('before');
    const start = tree();
    const bytes = Buffer.from(long('new'));
    // Cut in the middle of a character.
    fs.writeFileSync(path.join(folder, 'src/new.js'), bytes.subarray(0, bytes.indexOf(0xc3) + 1));
    expect(await takeBack(jobFor({ plainDisk: true }))).toEqual([]);
    expect(tree()).toEqual(start);
    put('src/new.js', 'mine\n');
    expect(await takeBack(jobFor({ plainDisk: true }))).toEqual([{ path: 'src/new.js', why: 'changed_since' }]);
    expect(tree()).toEqual({ ...start, 'src/new.js': '644 mine\n' });
    // Where files appear whole, the beginning of one was written by somebody else.
    put('src/new.js', long('new').slice(0, 40));
    expect(await takeBack(jobFor())).toEqual([{ path: 'src/new.js', why: 'changed_since' }]);
  });
});

describe('taking back what was interrupted', () => {
  it('takes back what is new, and leaves and names what is neither old nor new', async () => {
    setUp('after');
    put('run.sh', 'echo mine\n', 0o755);
    fs.rmSync(path.join(folder, 'src/new.js'));
    put('src/.ai-collab-s1-x-7.tmp', 'half');
    const untouched = others();
    expect(await takeBack(jobFor())).toEqual([{ path: 'run.sh', why: 'changed_since' }]);
    const now = tree();
    expect(now['run.sh']).toBe('755 echo mine\n');
    expect(now['src/cart.js']).toBe(`644 ${long('cart')}`);
    expect(now['old/page.html']).toBe(`600 ${long('page')}`);
    expect(now['new']).toBeUndefined();
    expect(Object.keys(now).filter((name) => name.includes('.tmp'))).toEqual(['src/.ai-collab-other-0.tmp']);
    expect(others()).toEqual(untouched);
    expect(await takeBack(jobFor())).toEqual([{ path: 'run.sh', why: 'changed_since' }]);
  });

  it('decides nothing while a file cannot be read', async () => {
    setUp('after');
    const { open } = fsp;
    vi.spyOn(fsp, 'open').mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith('cart.js')) throw Object.assign(new Error('closed'), { code: 'EACCES' });
      return open(file, ...rest);
    });
    const before = tree();
    await expect(takeBack(jobFor())).rejects.toThrow('src/cart.js cannot be read');
    expect(tree()).toEqual(before);
  });

  it('refuses a name for the set that would lead somewhere else', async () => {
    setUp('before');
    await expect(takeBack(jobFor({ setId: '../x' }))).rejects.toThrow();
    await expect(swapFiles(jobFor({ setId: '../x' }), never)).rejects.toThrow();
  });
});

describe('when the program is killed', () => {
  let out = '';
  beforeAll(async () => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-swap-child-'));
    // One file that starts quickly, since it is started for every single step.
    await build({
      configFile: false,
      logLevel: 'error',
      ssr: { noExternal: true },
      build: {
        ssr: path.resolve('tests/swap-child.ts'), outDir: out, target: 'node22', minify: false,
        rollupOptions: { output: { entryFileNames: 'child.mjs' } },
      },
    });
  }, 60_000);
  afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

  /** How many steps the child took, or null when it was killed. */
  function run(task: Omit<ChildTask, 'plainDiskFile'>): Promise<number | null> {
    const plainDiskFile = path.join(task.job.folder, '..', 'plain-disk');
    const child = spawn(process.execPath, [path.join(out, 'child.mjs'), JSON.stringify({ ...task, plainDiskFile })], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let [said, wrong] = ['', ''];
    child.stdout.on('data', (chunk) => (said += chunk));
    child.stderr.on('data', (chunk) => (wrong += chunk));
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (_code, signal) => {
        if (signal === 'SIGKILL') resolve(null);
        else if (said) resolve(Number(said));
        else reject(new Error(wrong));
      });
    });
  }

  const cases = (['apply', 'undo'] as const).flatMap((direction) =>
    [true, false].map((hardLinks) => ({ direction, hardLinks })),
  );
  it.each(cases)('at any step of $direction, everything can be put back (hard links: $hardLinks)', async ({ direction, hardLinks }) => {
    if (!hardLinks) withoutHardLinks();
    const start = direction === 'apply' ? 'before' : 'after';
    const texts = new Map(STEPS.map((step) => [step.path, [step.before, step.after]]));
    const top = root;
    let halfDone = 0;
    const attempt = async (killAt: number, what: ChildTask['what']): Promise<number | null> => {
      // Every try has a folder of its own, so that several can run side by side. Between two waits
      // only one of them is at work, and `folder` is the one it uses.
      const place = path.join(top, crypto.randomUUID());
      const mine = path.join(place, 'shop');
      folder = mine;
      setUp(start);
      const [before, untouched] = [tree(), others()];
      const plain = () => fs.existsSync(path.join(place, 'plain-disk'));
      const job = { ...jobFor({ direction }), folder: mine };
      if (what === 'takeBack') expect(await run({ job, what: 'swap', killAt: 0, hardLinks })).toBeGreaterThan(0);
      const steps = await run({ job: { ...job, plainDisk: plain() }, what, killAt, hardLinks });

      folder = mine;
      const now = tree();
      if (steps === null && what === 'swap' && !isDeepStrictEqual(now, before)) halfDone += 1;
      // At no moment is there anything but an old text, a new one, or the noted beginning of a new file.
      for (const [name, sides] of texts) {
        const file = path.join(mine, name);
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        const target = direction === 'apply' ? sides[1] : sides[0];
        const origin = direction === 'apply' ? sides[0] : sides[1];
        const begun = plain() && origin === null && text !== null && target!.startsWith(text);
        expect(sides.includes(text) || begun, `${name} after step ${killAt}`).toBe(true);
      }
      expect(await takeBack({ ...job, plainDisk: plain() })).toEqual([]);
      folder = mine;
      expect(tree(), `after step ${killAt} of ${what}`).toEqual(before);
      expect(others()).toEqual(untouched);
      fs.rmSync(place, { recursive: true, force: true });
      return steps;
    };
    for (const what of ['swap', 'takeBack'] as const) {
      const steps = await attempt(0, what);
      expect(steps).toBeGreaterThan(20);
      const all = Array.from({ length: steps! }, (_, i) => i + 1);
      await inParallel(all, 4, async (killAt) => expect(await attempt(killAt, what), `step ${killAt}`).toBeNull());
      if (what === 'swap') expect(halfDone).toBeGreaterThan(5);
    }
  }, 240_000);
});
