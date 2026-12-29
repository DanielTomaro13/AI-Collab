import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import { inParallel } from '../src/server/changes/parallel.js';
import type { ProjectRecord } from '../src/server/db/repo.js';
import { CHANGE_LIMITS, type ChangeSet, type FileRef } from '../src/shared/changes.js';
import type { ChildTask } from './changes-child.js';
import {
  addProject, fileOf, good, makeRoot, openChanges, openRun, openSet, readFiles, refusal, runWith, writeFiles, type Changes, type Edit,
} from './changes-harness.js';

/** From the owner's yes to files in the project folder, and back. */

const FILES = {
  'src/cart.js': 'one\ntwo\nthree\nfour\nfive\nsix\n',
  'src/total.js': 'const total = 1;\n',
  'price.js': 'tax=1\n',
  'old.html': '<p>old</p>\n',
  'mine.txt': 'my own\n',
};
const EDITS: Record<string, Edit> = {
  'src/cart.js': { old: 'two', text: '2' },
  'src/total.js': { old: 'const total = 1;', text: 'const total = 2;' },
  'lib/deep/new.js': 'new\n',
  'price.js': { old: 'tax=1', text: 'tax=2' },
  'old.html': null,
};
const AFTER = {
  'src/cart.js': FILES['src/cart.js'].replace('two', '2'),
  'src/total.js': 'const total = 2;\n',
  'lib/deep/new.js': 'new\n',
  'price.js': 'tax=2\n',
  'mine.txt': 'my own\n',
};
const FIRST = ['src/cart.js', 'src/total.js', 'lib/deep/new.js'];

let c: Changes;
let shop: ProjectRecord;
let thread = '';
const others: Changes[] = [];

beforeEach(() => {
  c = openChanges(makeRoot());
  shop = addProject(c, 'shop', FILES);
  thread = c.repo.createThread({ title: 'Fix the cart' }).id;
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const one of [c, ...others.splice(0)]) if (!one.db.isClosed) one.db.close();
  fs.rmSync(c.root, { recursive: true, force: true });
});
const folder = () => readFiles(shop.path);
/** The app stops and starts again. */
async function restart(): Promise<void> {
  c.db.close();
  c = openChanges(c.root);
  await c.service.recover();
}
async function waitingSet(edits = EDITS, threadId = thread): Promise<ChangeSet> {
  await runWith(c, threadId, shop, edits);
  return openSet(c, threadId);
}
const statuses = (threadId = thread) => c.service.list(threadId).map((set) => [set.status, set.files.map((file) => file.path)]);
const full = () => Object.assign(new Error('full'), { code: 'ENOSPC' });
/** Does something after the files were checked and right before the first one is written. */
function atTheLastMoment(what: () => void): void {
  const durably = c.db.durably.bind(c.db);
  vi.spyOn(c.db, 'durably').mockImplementationOnce((work) => {
    what();
    return durably(work);
  });
}

describe('applying', () => {
  it('writes exactly the files that the owner chose, and the others go on waiting', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    const sets = await c.service.apply(set.id, files);
    expect(folder()).toEqual({ ...FILES, 'src/cart.js': AFTER['src/cart.js'], 'src/total.js': AFTER['src/total.js'], 'lib/deep/new.js': 'new\n' });
    expect(sets.map((one) => [one.status, one.canUndo, one.files.map((file) => file.path)])).toEqual([
      ['applied', true, ['lib/deep/new.js', 'src/cart.js', 'src/total.js']],
      ['open', false, ['old.html', 'price.js']],
    ]);
    expect(sets[0]).toMatchObject({ id: set.id, number: set.number, blocked: null, decidedAt: expect.any(Number) });
    expect(sets[1]!.number).toBeGreaterThan(set.number);
    expect(c.events.slice(-2).map((event) => event.payload)).toEqual([{ files: 2 }, { files: 2 }]);

    const rest = await c.service.apply(sets[1]!.id, good(c, sets[1]!));
    expect(folder()).toEqual(AFTER);
    expect(rest.map((one) => one.status)).toEqual(['applied', 'applied']);
  });

  it('leaves nothing behind when everything else was left out', async () => {
    const set = await waitingSet();
    for (const name of ['old.html', 'price.js']) {
      c.service.look(set.id, { path: name, digest: fileOf(set, name).digest, keep: false });
    }
    await c.service.apply(set.id, good(c, set, FIRST));
    expect(statuses()).toEqual([['applied', [...FIRST].sort()]]);
  });

  it('does it once, however often it is asked for', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    const [a, b] = await Promise.all([c.service.apply(set.id, files), c.service.apply(set.id, files)]);
    expect(b).toEqual(a);
    writeFiles(shop.path, { 'src/cart.js': 'mine now\n' });
    expect(await c.service.apply(set.id, files)).toEqual(a);
    expect(folder()['src/cart.js']).toBe('mine now\n');
    // Another device still shows all five as waiting there.
    const all = set.files.map(({ path: name, digest }) => ({ path: name, digest }));
    expect(await refusal(c.service.apply(set.id, all))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'old.html': 'changed_since', 'price.js': 'changed_since' },
    });
    expect(folder()['old.html']).toBeDefined();
  });

  it('takes one of two devices that choose different files at the same time', async () => {
    const set = await waitingSet();
    const [first, second] = [good(c, set, ['src/cart.js']), good(c, set, ['price.js'])];
    const [a, b] = await Promise.allSettled([c.service.apply(set.id, first), c.service.apply(set.id, second)]);
    expect([a.status, b.status]).toEqual(['fulfilled', 'rejected']);
    expect(folder()).toEqual({ ...FILES, 'src/cart.js': AFTER['src/cart.js'] });
  });

  it('refuses what was not looked at, is another version, was left out or is not there', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    const { digest } = fileOf(set, 'price.js');
    c.service.look(set.id, { path: 'src/total.js', digest: fileOf(set, 'src/total.js').digest, keep: false });
    expect(
      await refusal(
        c.service.apply(set.id, [
          files[0]!, files[1]!, { path: 'lib/deep/new.js', digest }, { path: 'price.js', digest }, { path: '../x', digest },
        ]),
      ),
    ).toEqual({
      code: 'CHANGES_OUTDATED',
      files: { 'src/total.js': 'changed_since', 'lib/deep/new.js': 'changed_since', 'price.js': 'not_seen', '../x': 'changed_since' },
    });
    expect(folder()).toEqual(FILES);
    expect(statuses()).toEqual([['open', Object.keys(EDITS).sort()]]);
    expect(await refusal(() => c.service.look(set.id, { path: 'price.js', digest: files[0]!.digest, keep: true }))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'price.js': 'changed_since' },
    });
    expect(await refusal(c.service.apply('nowhere', files))).toEqual({ code: 'NOT_FOUND' });
  });

  it('refuses while agents work, for a closed folder, and for one that is gone', async () => {
    const set = await waitingSet();
    const files = good(c, set);
    const run = await openRun(c, thread, shop);
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'RUN_CONFLICT' });
    await run.close();
    c.repo.setProjectChanges(shop.id, false);
    expect(openSet(c, thread).blocked).toBe('folder_closed');
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    c.repo.setProjectChanges(shop.id, true);
    fs.renameSync(shop.path, `${shop.path}-away`);
    expect(openSet(c, thread).blocked).toBe('folder_missing');
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    fs.symlinkSync(`${shop.path}-away`, shop.path);
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    fs.unlinkSync(shop.path);
    fs.renameSync(`${shop.path}-away`, shop.path);
    c.repo.deleteProject(shop.id);
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    expect(folder()).toEqual(FILES);
    expect(statuses()).toEqual([['open', Object.keys(EDITS).sort()]]);
    // The same folder, added again.
    c.repo.setProjectChanges(c.repo.createProject({ name: 'shop', path: shop.path }).id, true);
    await c.service.apply(set.id, files);
    expect(folder()).toEqual(AFTER);
  });

  it.each([
    ['the folder is closed for changes', 'CHANGES_CLOSED', () => c.repo.setProjectChanges(shop.id, false)],
    ['the folder is removed', 'CHANGES_CLOSED', () => c.repo.deleteProject(shop.id)],
    ['the conversation is being deleted', 'NOT_FOUND', () => c.deleting.add(thread)],
    [
      'a file is left out',
      'CHANGES_OUTDATED',
      () => c.service.look(openSet(c, thread).id, { path: 'price.js', digest: fileOf(openSet(c, thread), 'price.js').digest, keep: false }),
    ],
  ])('writes nothing when %s while the files are being checked', async (_what, code, happens) => {
    const set = await waitingSet();
    const files = good(c, set);
    atTheLastMoment(() => void happens());
    expect(await refusal(c.service.apply(set.id, files))).toMatchObject({ code });
    expect(folder()).toEqual(FILES);
    expect(c.repo.db.get('SELECT status FROM change_sets WHERE id = ?', set.id)).toEqual({ status: 'open' });
  });

  it('asks for a look at the text that was joined, also when the change was good before', async () => {
    const set = await waitingSet({ 'src/cart.js': { old: 'two', text: '2' } });
    const files = good(c, set);
    writeFiles(shop.path, { 'src/cart.js': FILES['src/cart.js'].replace('six', '6') });
    const now = folder();
    expect(await refusal(c.service.apply(set.id, files))).toMatchObject({ code: 'CHANGES_OUTDATED' });
    const { path: name, digest, state } = fileOf(openSet(c, thread), 'src/cart.js');
    expect(state).toBe('joined');
    expect(await refusal(c.service.apply(set.id, [{ path: name, digest }]))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'src/cart.js': 'not_seen' },
    });
    expect(folder()).toEqual(now);
  });

  it('writes nothing when the owner has changed one of the files, and joins it', async () => {
    const set = await waitingSet();
    const files = good(c, set);
    writeFiles(shop.path, { 'src/cart.js': FILES['src/cart.js'].replace('six', '6'), 'price.js': 'tax=3\n', 'old.html': null });
    const now = folder();
    expect(await refusal(c.service.apply(set.id, files))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'src/cart.js': 'changed_since', 'price.js': 'same_lines', 'old.html': 'changed_since' },
    });
    expect(folder()).toEqual(now);
    const next = openSet(c, thread);
    expect(next.files.map((file) => [file.path, file.state, file.seen])).toEqual([
      ['lib/deep/new.js', 'ok', true], ['price.js', 'clash', true], ['src/cart.js', 'joined', false], ['src/total.js', 'ok', true],
    ]);
    await c.service.apply(next.id, good(c, next, ['lib/deep/new.js', 'src/cart.js', 'src/total.js']));
    expect(folder()).toEqual({
      'lib/deep/new.js': 'new\n', 'src/total.js': AFTER['src/total.js'], 'price.js': 'tax=3\n', 'mine.txt': 'my own\n',
      'src/cart.js': 'one\n2\nthree\nfour\nfive\n6\n',
    });
  });

  it('checks the names and the texts again, against what is in the folder now', async () => {
    const set = await waitingSet({ 'src/New.js': 'x\n', 'lib/a.js': 'a\n', 'notes.md': `see ${c.copies}\n`, 'ok.js': 'ok\n' });
    // The text with the path of a copy was refused already when the agent wrote it.
    expect(set.files.map((file) => file.path)).toEqual(['lib/a.js', 'ok.js', 'src/New.js']);
    const files = good(c, set);
    writeFiles(shop.path, { 'src/new.js': 'mine\n', 'Lib/b.js': 'mine\n' });
    expect(await refusal(c.service.apply(set.id, files))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'src/New.js': 'same_name', 'lib/a.js': 'same_name' },
    });
    expect(openSet(c, thread).files.map((file) => file.problem)).toEqual(['same_name', null, 'same_name']);
    c.db.run(
      "UPDATE changed_files SET after_text = ? WHERE path = 'ok.js'", `token = "${'gh' + 'p_'}${'a1B2'.repeat(9)}"\n`,
    );
    expect(await refusal(c.service.apply(set.id, files.filter((file) => file.path === 'ok.js')))).toMatchObject({ files: { 'ok.js': 'secret_text' } });
    expect(folder()).toEqual({ ...FILES, 'src/new.js': 'mine\n', 'Lib/b.js': 'mine\n' });
  });

  it('takes turns when two conversations use one folder', async () => {
    const second = c.repo.createThread({ title: 'Other' }).id;
    const [a, b] = [await waitingSet(), await waitingSet({ 'src/cart.js': { old: 'six', text: '6' }, 'b.js': 'b\n' }, second)];
    const results = await Promise.allSettled([c.service.apply(a.id, good(c, a)), c.service.apply(b.id, good(c, b))]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(folder()).toEqual(AFTER);
    const next = openSet(c, second);
    expect(fileOf(next, 'src/cart.js').state).toBe('joined');
    await c.service.apply(next.id, good(c, next));
    expect(folder()).toEqual({ ...AFTER, 'b.js': 'b\n', 'src/cart.js': 'one\n2\nthree\nfour\nfive\n6\n' });
  });

  it('makes a run in the same folder wait until all files are written', async () => {
    const second = c.repo.createThread().id;
    const set = await waitingSet();
    const applying = c.service.apply(set.id, good(c, set));
    const run = await openRun(c, second, shop);
    expect(readFiles(run.dir!)).toEqual(AFTER);
    await applying;
    await run.close();
  });

  it('also takes turns for a folder inside another one', async () => {
    const part = addProject(c, 'shop/src', {});
    const second = c.repo.createThread().id;
    await runWith(c, second, part, { 'cart.js': { old: 'six', text: '6' } });
    const [a, b] = [await waitingSet(), openSet(c, second)];
    const results = await Promise.allSettled([c.service.apply(a.id, good(c, a)), c.service.apply(b.id, good(c, b))]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(folder()).toEqual(AFTER);
    expect(fileOf(openSet(c, second), 'cart.js').state).toBe('joined');
  });

  it('lets a stopped run go while it waits for the folder', async () => {
    const set = await waitingSet();
    const applying = c.service.apply(set.id, good(c, set));
    const stop = new AbortController();
    const opening = c.service.openRun({ threadId: c.repo.createThread().id, runId: 'stopped', project: shop, signal: stop.signal });
    stop.abort();
    await expect(opening).rejects.toThrow();
    await applying;
    expect(folder()).toEqual(AFTER);
    expect(fs.existsSync(path.join(c.copies, shop.id)) ? fs.readdirSync(path.join(c.copies, shop.id)) : []).toEqual([]);
    // It is out of the line as well, so the folder can be used again.
    await c.service.undo(set.id);
    expect(folder()).toEqual(FILES);
  });

  it('writes 300 files without holding up the rest of the app', async () => {
    const names = Array.from({ length: CHANGE_LIMITS.files }, (_, i) => `src/part${i % 10}/file${i}.js`);
    const set = await waitingSet(Object.fromEntries(names.map((name) => [name, `// ${name}\n`.repeat(50)])));
    const files = good(c, set);
    // Counted in turns that others get and in processor time, which other programs do not change.
    let turns = 0;
    let longest = 0;
    const start = process.cpuUsage();
    let last = start;
    let next = setImmediate(function turn() {
      const { user, system } = process.cpuUsage(last);
      turns += 1;
      longest = Math.max(longest, (user + system) / 1000);
      last = process.cpuUsage();
      next = setImmediate(turn);
    });
    await c.service.apply(set.id, files);
    clearImmediate(next);
    const all = process.cpuUsage(start);
    expect(Object.keys(folder())).toHaveLength(names.length + Object.keys(FILES).length);
    expect(turns).toBeGreaterThan(names.length);
    // On a slow computer everything takes longer, but no piece is ever a large part of the work.
    expect(longest).toBeLessThan(Math.max(150, (all.user + all.system) / 1000 / 3));
  }, 60_000);
});

describe('when writing fails', () => {
  it('puts everything back, and says that there is no room', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    vi.spyOn(fsp, 'statfs').mockResolvedValue({ bavail: 1, bsize: 4096 } as never);
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    vi.restoreAllMocks();
    const { linkSync } = fs;
    vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw full(); });
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    fs.linkSync = linkSync;
    expect(folder()).toEqual(FILES);
    expect(fs.existsSync(path.join(shop.path, 'lib'))).toBe(false);
    // One set again, with everything that the owner has looked at.
    expect(statuses()).toEqual([['open', Object.keys(EDITS).sort()]]);
    expect(openSet(c, thread)).toMatchObject({ id: set.id, note: null, decidedAt: null });
    vi.restoreAllMocks();
    await c.service.apply(set.id, files);
    expect(statuses().map(([status]) => status)).toEqual(['applied', 'open']);
  });

  it('puts everything back when it cannot be saved as done', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    const durably = c.db.durably.bind(c.db);
    let writes = 0;
    vi.spyOn(c.db, 'durably').mockImplementation((work) => {
      writes += 1;
      if (writes === 2) {
        expect(folder()['src/total.js']).toBe(AFTER['src/total.js']);
        throw new Error('database or disk is full');
      }
      return durably(work);
    });
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    expect(folder()).toEqual(FILES);
    expect(statuses()).toEqual([['open', Object.keys(EDITS).sort()]]);
  });

  it('says so when not even that can be saved, and tries again later', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    const durably = c.db.durably.bind(c.db);
    let writes = 0;
    const saving = vi.spyOn(c.db, 'durably').mockImplementation((work) => {
      writes += 1;
      if (writes > 1) throw new Error('database or disk is full');
      return durably(work);
    });
    const sets = await c.service.apply(set.id, files);
    expect(sets.map((one) => [one.status, one.note?.what ?? null])).toEqual([['applying', 'stuck'], ['open', null]]);
    expect(folder()).toEqual(FILES);
    saving.mockRestore();
    await c.service.recover(set.id);
    expect(statuses()).toEqual([['open', Object.keys(EDITS).sort()]]);
    expect(openSet(c, thread).note).toEqual({ what: 'put_back', files: [] });
  });

  it('keeps what the owner saves in the same moment', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    const { renameSync } = fs;
    let done = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renameSync(from, to);
      if (!done && String(to).startsWith(shop.path)) {
        done = true;
        writeFiles(shop.path, { 'src/total.js': 'saved by me\n' });
      }
    });
    expect(await refusal(c.service.apply(set.id, files))).toMatchObject({ code: 'CHANGES_OUTDATED', files: { 'src/total.js': expect.any(String) } });
    expect(folder()).toEqual({ ...FILES, 'src/total.js': 'saved by me\n' });
    expect(fileOf(openSet(c, thread), 'src/total.js')).toMatchObject({ state: 'clash', problem: 'same_lines' });
  });

  it('is stuck while the folder cannot be reached, and everything else says so', async () => {
    const second = c.repo.createThread().id;
    const other = await waitingSet({ 'b.js': 'b\n' }, second);
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    const { linkSync } = fs;
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      linkSync(from, to);
      fs.renameSync(shop.path, `${shop.path}-away`);
    });
    const sets = await c.service.apply(set.id, files);
    vi.restoreAllMocks();
    expect(sets[0]).toMatchObject({ status: 'applying', note: { what: 'stuck', files: [] }, blocked: 'folder_missing' });
    expect(await refusal(() => c.service.assertMayDelete(thread))).toEqual({ code: 'CHANGES_WAITING' });
    c.service.assertMayDelete(second);
    await restart();
    expect(c.service.list(thread)[0]).toMatchObject({ status: 'applying', note: { what: 'stuck' }, blocked: 'folder_missing' });
    fs.renameSync(`${shop.path}-away`, shop.path);
    expect(c.service.list(thread)[0]!.blocked).toBeNull();
    expect(await refusal(c.service.apply(other.id, good(c, other)))).toEqual({ code: 'CHANGES_WAITING' });
    expect(await refusal(() => c.service.discard(set.id))).toEqual({ code: 'CHANGES_WAITING' });

    // A run in that folder tries again by itself, also one of another conversation.
    const run = await openRun(c, second, shop);
    expect(run.problem).toBeNull();
    expect(readFiles(run.dir!)).toEqual({ ...FILES, 'b.js': 'b\n' });
    await run.close();
    expect(folder()).toEqual(FILES);
    expect(openSet(c, thread)).toMatchObject({ id: set.id, note: { what: 'put_back', files: [] } });
    expect(openSet(c, thread).files).toHaveLength(5);
  });

  it('can be given up when the app was killed while it wrote, and the folder is gone at the next start', async () => {
    const set = await waitingSet();
    c.db.run("UPDATE change_sets SET status = 'applying', note_json = NULL WHERE id = ?", set.id);
    fs.renameSync(shop.path, `${shop.path}-away`);
    await restart();
    expect(c.service.list(thread)[0]).toMatchObject({ status: 'applying', note: { what: 'stuck', files: [] } });
    expect(c.service.giveUp(set.id).map((file) => file.path)).toEqual(Object.keys(EDITS).sort());
    expect(c.service.list(thread)[0]!.status).toBe('open');
  });

  it('can be given up on the Mac, which writes nothing', async () => {
    const set = await waitingSet();
    const files = good(c, set, FIRST);
    expect(await refusal(() => c.service.giveUp(set.id))).toMatchObject({ code: 'CHANGES_OUTDATED' });
    const { linkSync } = fs;
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      linkSync(from, to);
      fs.renameSync(shop.path, `${shop.path}-away`);
    });
    await c.service.apply(set.id, files);
    vi.restoreAllMocks();
    fs.renameSync(`${shop.path}-away`, shop.path);
    const half = folder();
    expect(half['src/cart.js']).toBe(AFTER['src/cart.js']);
    expect(c.service.giveUp(set.id).map((file) => file.path)).toEqual([...FIRST].sort());
    expect(folder()).toEqual(half);
    expect(openSet(c, thread)).toMatchObject({ id: set.id, note: { what: 'given_up', files: [...FIRST].sort() } });
    // What is in the folder already does not wait any more.
    await (await openRun(c, thread, shop)).close();
    const left = openSet(c, thread);
    await c.service.apply(left.id, good(c, left));
    const names = Object.keys(folder()).filter((name) => !name.includes('.ai-collab-'));
    expect(Object.fromEntries(names.map((name) => [name, folder()[name]]))).toEqual(AFTER);
  });
});

describe('undoing', () => {
  async function applied(edits = EDITS): Promise<ChangeSet> {
    const set = await waitingSet(edits);
    await c.service.apply(set.id, good(c, set));
    return c.service.list(thread).find((one) => one.id === set.id)!;
  }

  it('puts all files back, also in a closed folder and without the conversation', async () => {
    const set = await applied();
    c.repo.setProjectChanges(shop.id, false);
    c.service.assertMayDelete(thread);
    expect(c.repo.deleteThread(thread)).toBe(true);
    expect(c.service.listApplied()).toEqual([
      {
        number: set.number, id: set.id, folderName: 'shop', folderPath: shop.path, conversation: null, status: 'applied',
        files: 5, canUndo: true, decidedAt: set.decidedAt,
      },
    ]);
    expect(await c.service.undo(set.id)).toEqual([]);
    expect(folder()).toEqual(FILES);
    expect(fs.readdirSync(shop.path).sort()).toEqual(['mine.txt', 'old.html', 'price.js', 'src']);
    expect(c.service.listApplied()).toEqual([]);
  });

  it('puts nothing back when the folder is removed while the files are being checked', async () => {
    const set = await applied();
    atTheLastMoment(() => void c.repo.deleteProject(shop.id));
    expect(await refusal(c.service.undo(set.id))).toEqual({ code: 'CHANGES_CLOSED' });
    expect(folder()).toEqual(AFTER);
  });

  it('gives back the permissions that a deleted file had when the owner said yes', async () => {
    const old = path.join(shop.path, 'old.html');
    const mode = (file: string): number => fs.statSync(file).mode & 0o777;
    const set = await waitingSet();
    fs.chmodSync(old, 0o600);
    await c.service.apply(set.id, good(c, set));
    const added = path.join(shop.path, 'lib/deep/new.js');
    fs.chmodSync(added, 0o700);
    const { unlinkSync } = fs;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      unlinkSync(file);
      if (file === added) throw full();
    });
    expect(await refusal(c.service.undo(set.id))).toEqual({ code: 'CHANGES_CLOSED' });
    vi.restoreAllMocks();
    expect(folder()).toEqual(AFTER);
    expect(mode(added)).toBe(0o700);
    await c.service.undo(set.id);
    expect(mode(old)).toBe(0o600);
  });

  it('does it once, however often it is asked for', async () => {
    const set = await applied();
    const [a, b] = await Promise.all([c.service.undo(set.id), c.service.undo(set.id)]);
    expect(b).toEqual(a);
    expect(a.map((one) => [one.status, one.canUndo, one.blocked])).toEqual([['undone', false, null]]);
    writeFiles(shop.path, { 'price.js': 'tax=2\n' });
    await c.service.undo(set.id);
    expect(folder()['price.js']).toBe('tax=2\n');
    expect(await refusal(c.service.apply(set.id, [{ path: 'price.js', digest: fileOf(set, 'price.js').digest }]))).toMatchObject({ code: 'CHANGES_OUTDATED' });
  });

  it('puts nothing back when one of the files was changed after that', async () => {
    const set = await applied();
    writeFiles(shop.path, { 'price.js': 'tax=7\n', 'old.html': 'again\n', 'lib/deep/new.js': null });
    const now = folder();
    expect(await refusal(c.service.undo(set.id))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'lib/deep/new.js': 'changed_since', 'old.html': 'changed_since', 'price.js': 'changed_since' },
    });
    expect(folder()).toEqual(now);
    expect(c.service.list(thread)[0]).toMatchObject({ status: 'applied', canUndo: true });
  });

  it('still works when an update has closed the name of a file or something in its text', async () => {
    const set = await applied({ 'price.js': { old: 'tax=1', text: 'tax=2' }, 'src/total.js': EDITS['src/total.js']! });
    const rename = (from: string, to: string): void => fs.renameSync(path.join(shop.path, from), path.join(shop.path, to));
    const key = `key = ${'AKIA'}${'A2B3'.repeat(4)}\n`;
    rename('price.js', 'google-credentials.json');
    c.db.run("UPDATE changed_files SET path = 'google-credentials.json' WHERE path = 'price.js'");
    writeFiles(shop.path, { 'src/total.js': key });
    c.db.run("UPDATE changed_files SET after_text = ? WHERE path = 'src/total.js'", key);
    await c.service.undo(set.id);
    expect(folder()).toMatchObject({ 'google-credentials.json': FILES['price.js'], 'src/total.js': FILES['src/total.js'] });
    // Such a file is still never read for a copy, and nothing new is written into it.
    const run = await openRun(c, thread, shop);
    expect(Object.keys(readFiles(run.dir!)).filter((name) => name.endsWith('.json'))).toEqual([]);
    await run.close();
  });

  it('needs the folder and that nobody works in the conversation', async () => {
    const set = await applied();
    const run = await openRun(c, thread, shop);
    expect(c.service.list(thread)[0]!.blocked).toBe('working');
    expect(await refusal(c.service.undo(set.id))).toEqual({ code: 'RUN_CONFLICT' });
    await run.close();
    c.repo.deleteProject(shop.id);
    expect(c.service.list(thread)[0]!.blocked).toBe('folder_missing');
    expect(await refusal(c.service.undo(set.id))).toEqual({ code: 'CHANGES_CLOSED' });
    expect(folder()).toEqual(AFTER);
  });

  it('keeps changes that wait on top of the applied ones, as a clash or joined', async () => {
    const set = await applied({ 'src/cart.js': { old: 'two', text: '2' } });
    await runWith(c, thread, shop, { 'src/cart.js': { old: 'six', text: '6' }, 'b.js': 'b\n' }, 'grok');
    await c.service.undo(set.id);
    const run = await openRun(c, thread, shop);
    expect(readFiles(run.dir!)['src/cart.js']).toBe(FILES['src/cart.js'].replace('six', '6'));
    expect(fileOf(openSet(c, thread), 'src/cart.js')).toMatchObject({ state: 'joined', added: 1, removed: 1 });
    await run.close();
  });

  it('is possible for 90 days, then only the list of files is kept', async () => {
    const [set, day] = [await applied(), 86_400_000];
    c.db.run('UPDATE change_sets SET decided_at = ?', Date.now() - 89 * day);
    await restart();
    expect(c.service.list(thread)[0]!.canUndo).toBe(true);
    c.db.run('UPDATE change_sets SET decided_at = ?', Date.now() - 91 * day);
    await restart();
    const old = c.service.list(thread)[0]!;
    expect(old).toMatchObject({ status: 'applied', canUndo: false });
    expect(old.files.map((file) => [file.path, file.kind])).toEqual(set.files.map((file) => [file.path, file.kind]));
    expect(c.db.get('SELECT COUNT(*) AS n FROM changed_files WHERE before_text IS NOT NULL OR after_text IS NOT NULL')).toEqual({ n: 0 });
    expect(await refusal(c.service.undo(set.id))).toEqual({ code: 'CHANGES_OUTDATED', files: {} });
    expect(await refusal(() => c.service.rows(set.id, 'price.js', 0))).toEqual({ code: 'NOT_FOUND' });
    expect(c.service.listApplied()[0]).toMatchObject({ canUndo: false });
    expect(folder()).toEqual(AFTER);
  });
});

describe('throwing away', () => {
  it('takes what waits and nothing else', async () => {
    const set = await waitingSet();
    const [applied, rest] = await c.service.apply(set.id, good(c, set, FIRST));
    expect(await refusal(() => c.service.discard(applied!.id))).toMatchObject({ code: 'CHANGES_OUTDATED' });
    expect(c.service.discard(rest!.id).map((one) => one.id)).toEqual([set.id]);
    expect(await refusal(() => c.service.discard(rest!.id))).toEqual({ code: 'NOT_FOUND' });
    expect(folder()['old.html']).toBeDefined();
    await c.service.undo(set.id);
    expect(folder()).toEqual(FILES);
  });

  it('ends an apply that has not begun yet', async () => {
    const set = await waitingSet();
    const applying = c.service.apply(set.id, good(c, set));
    c.service.discard(set.id);
    expect(await refusal(applying)).toEqual({ code: 'NOT_FOUND' });
    expect(folder()).toEqual(FILES);
  });
});

describe('deleting the conversation', () => {
  it('and applying at the same time: one of the two is refused before it has done anything', async () => {
    const set = await waitingSet();
    const files = good(c, set);
    const applying = c.service.apply(set.id, files);
    // The deletion begins while the files are still being compared.
    c.service.assertMayDelete(thread);
    c.deleting.add(thread);
    expect(await refusal(applying)).toEqual({ code: 'NOT_FOUND' });
    c.service.assertMayDelete(thread);
    expect(folder()).toEqual(FILES);
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'NOT_FOUND' });

    c.deleting.clear();
    const again = c.service.apply(set.id, files);
    await vi.waitFor(() => expect(c.service.list(thread)[0]).toMatchObject({ status: 'applying', blocked: 'writing' }), { interval: 0 });
    expect(await refusal(() => c.service.assertMayDelete(thread))).toEqual({ code: 'CHANGES_WAITING' });
    await again;
    c.service.assertMayDelete(thread);
  });
});

describe('when the app is killed', () => {
  let out = '';
  beforeAll(async () => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-changes-child-'));
    await build({
      configFile: false,
      logLevel: 'error',
      ssr: { noExternal: true },
      build: {
        ssr: path.resolve('tests/changes-child.ts'), outDir: path.join(out, 'db'), target: 'node22', minify: false,
        rollupOptions: { output: { entryFileNames: 'child.mjs' } },
      },
    });
    fs.cpSync(path.resolve('src/server/db/migrations'), path.join(out, 'db/migrations'), { recursive: true });
  }, 60_000);
  afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

  /** How many steps the child took, or null when it was killed. */
  function runChild(task: ChildTask): Promise<number | null> {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(out, 'db/child.mjs'), JSON.stringify(task)], {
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

  it.each([
    { what: 'apply' as const, hardLinks: true },
    { what: 'apply' as const, hardLinks: false },
    { what: 'undo' as const, hardLinks: true },
  ])('at any step of $what (hard links: $hardLinks), the next start puts everything back or it was done', async ({ what, hardLinks }) => {
    const set = await waitingSet();
    let files: FileRef[] = good(c, set, FIRST);
    if (what === 'undo') await c.service.apply(set.id, files);
    // Two of the other changes are made by hand, and must stay as they are.
    writeFiles(shop.path, { 'price.js': 'tax=2\n', 'old.html': null });
    const start = folder();
    c.db.close();
    const { root } = c;
    const mine = { 'price.js': 'tax=2\n', 'mine.txt': 'my own\n' };
    const then = {
      ...mine, 'src/cart.js': FILES['src/cart.js'], 'src/total.js': FILES['src/total.js'],
    };
    const written = { ...mine, 'src/cart.js': AFTER['src/cart.js'], 'src/total.js': AFTER['src/total.js'], 'lib/deep/new.js': 'new\n' };
    const [before, after] = what === 'apply' ? [then, written] : [written, then];
    expect(start).toEqual(before);
    let halfDone = 0;

    const attempt = async (killAt: number): Promise<number | null> => {
      const place = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-killed-')));
      fs.cpSync(root, place, { recursive: true });
      const shopNow = path.join(place, 'shop');
      const own = openChanges(place);
      own.db.run('UPDATE projects SET path = ?', shopNow);
      own.db.run('UPDATE change_sets SET folder_path = ?', shopNow);
      own.db.close();
      const steps = await runChild({ root: place, what, setId: set.id, files, killAt, hardLinks });
      const half = readFiles(shopNow);
      const wasHalf = [before, after].every((side) => JSON.stringify(side, Object.keys(side).sort()) !== JSON.stringify(half));

      const next = openChanges(place);
      try {
        await next.service.recover();
        const now = readFiles(shopNow);
        const sets = next.service.list(thread);
        const names = sets.map((one) => [one.status, one.files.length]);
        const isDone = what === 'apply' ? sets[0]!.status === 'applied' : sets[0]!.status === 'undone';
        if (steps === null && !isDone) halfDone += Number(wasHalf);
        expect(now, `files after step ${killAt}`).toEqual(isDone ? after : before);
        expect(fs.existsSync(path.join(shopNow, 'lib')), `folders after step ${killAt}`).toBe('lib/deep/new.js' in now);
        if (what === 'apply') expect(names, `sets after step ${killAt}`).toEqual(isDone ? [['applied', 3], ['open', 2]] : [['open', 5]]);
        else expect(names, `sets after step ${killAt}`).toEqual([[isDone ? 'undone' : 'applied', 3], ['open', 2]]);
        expect(sets[0]!.note?.files ?? []).toEqual([]);
        // Nothing is in the way of doing it again.
        await (what === 'apply' ? next.service.apply(set.id, files) : next.service.undo(set.id));
        expect(readFiles(shopNow)).toEqual(after);
      } finally {
        next.db.close();
        fs.rmSync(place, { recursive: true, force: true });
      }
      return steps;
    };
    const steps = (await attempt(0))!;
    expect(steps).toBeGreaterThan(20);
    const all = Array.from({ length: steps }, (_, i) => i + 1);
    await inParallel(all, 4, async (killAt) => expect(await attempt(killAt), `step ${killAt}`).toBeNull());
    expect(halfDone).toBeGreaterThan(3);
    c = openChanges(root);
    files = [];
  }, 240_000);
});
