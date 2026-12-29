import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANGE_LIMITS, type FileRef } from '../src/shared/changes.js';
import type { ProjectRecord } from '../src/server/db/repo.js';
import {
  addProject, blocksFor, fileOf, good, makeRoot, newRunId, openChanges, openRun, openSet, readFiles, refusal, runWith, suggest,
  writeFiles, type Changes,
} from './changes-harness.js';

/** The copy of a run and what agents suggest in it. Nothing here writes to the project folder. */

const FILES = {
  'src/cart.js': 'one\ntwo\nthree\nfour\nfive\nsix\n',
  'src/total.js': 'const total = 1;\n',
  'old.html': '<p>old</p>\n',
};
let c: Changes;
let shop: ProjectRecord;
let thread = '';

beforeEach(() => {
  c = openChanges(makeRoot());
  shop = addProject(c, 'shop', FILES);
  thread = c.repo.createThread({ title: 'Shop' }).id;
});
afterEach(() => {
  vi.restoreAllMocks();
  c.db.close();
  fs.rmSync(c.root, { recursive: true, force: true });
});
const copied = () => (fs.existsSync(path.join(c.copies, shop.id)) ? fs.readdirSync(path.join(c.copies, shop.id)) : []);

describe('the copy of a run', () => {
  it('holds the folder as it is now, and is gone when the run closes it', async () => {
    writeFiles(shop.path, { '.env': 'A=1\n' });
    const run = await openRun(c, thread, shop);
    expect(run.problem).toBeNull();
    expect(readFiles(run.dir!)).toEqual(FILES);
    await Promise.all([run.close(), run.close()]);
    expect(fs.existsSync(run.dir!)).toBe(false);
    expect(copied()).toEqual([]);
    expect(await suggest(run, 'claude', { 'src/total.js': null })).toMatchObject({ problem: 'not_allowed', changed: [] });
  });

  it('is one per run: the end of one does not touch the next', async () => {
    const [a, b] = await Promise.all([openRun(c, thread, shop), openRun(c, thread, shop)]);
    await a.close();
    expect(readFiles(b.dir!)).toEqual(FILES);
    expect(await suggest(b, 'grok', { 'new.js': 'x\n' })).toMatchObject({ changed: ['new.js'] });
    await b.close();
  });

  it('can be made again for the same run, also while the first one is being deleted', async () => {
    const id = newRunId();
    const run = await openRun(c, thread, shop, id);
    await suggest(run, 'claude', { 'src/total.js': { old: 'const total = 1;', text: 'const total = 2;' } });
    const closing = run.close();
    const again = await openRun(c, thread, shop, id);
    await closing;
    expect(readFiles(again.dir!)).toEqual({ ...FILES, 'src/total.js': 'const total = 2;\n' });
    await again.close();
  });

  it('says why there is none', async () => {
    c.repo.setProjectChanges(shop.id, false);
    expect(await openRun(c, thread, shop)).toMatchObject({ dir: null, problem: 'folder_closed' });
    c.repo.setProjectChanges(shop.id, true);
    fs.renameSync(shop.path, `${shop.path}-moved`);
    expect(await openRun(c, thread, shop)).toMatchObject({ dir: null, problem: 'folder_missing' });
    fs.renameSync(`${shop.path}-moved`, shop.path);
    c.repo.deleteProject(shop.id);
    expect(await openRun(c, thread, shop)).toMatchObject({ dir: null, problem: 'folder_missing' });
    expect(copied()).toEqual([]);
  });

  it('is given up at once when the run is stopped', async () => {
    const stop = new AbortController();
    const opening = c.service.openRun({ threadId: thread, runId: newRunId(), project: shop, signal: stop.signal });
    stop.abort();
    await expect(opening).rejects.toThrow();
    expect(copied()).toEqual([]);
    expect((await openRun(c, thread, shop)).problem).toBeNull();
  });
});

describe('what agents suggest', () => {
  it('waits for the owner and changes nothing in the folder', async () => {
    const run = await openRun(c, thread, shop);
    const result = await suggest(
      run, 'claude',
      { 'src/cart.js': { old: 'two', text: '2' }, 'lib/tax.js': 'tax\n', 'old.html': null },
      { about: 'Simpler.', messageId: 'm1' },
    );
    expect(result).toMatchObject({ changed: ['src/cart.js', 'lib/tax.js', 'old.html'], failed: [], problem: null });
    expect(result.activity).toContainEqual({ kind: 'change_file', detail: 'lib/tax.js', outcome: 'used' });
    expect(readFiles(run.dir!)).toEqual({
      'src/cart.js': 'one\n2\nthree\nfour\nfive\nsix\n', 'src/total.js': FILES['src/total.js'], 'lib/tax.js': 'tax\n',
    });
    expect(readFiles(shop.path)).toEqual(FILES);
    await run.close();
    const set = openSet(c, thread);
    expect(set).toMatchObject({ folder: 'shop', status: 'open', blocked: null, canUndo: false, note: null, decidedAt: null });
    expect(JSON.stringify(set)).not.toContain(c.root);
    expect(set.files.map(({ path: name, kind, added, removed }) => [name, kind, added, removed])).toEqual([
      ['lib/tax.js', 'new', 1, 0], ['old.html', 'deleted', 0, 1], ['src/cart.js', 'changed', 1, 1],
    ]);
    expect(fileOf(set, 'src/cart.js')).toMatchObject({
      seen: false, leftOut: false, state: 'ok', by: [{ agent: 'claude', about: 'Simpler.', messageId: 'm1' }],
    });
    expect(c.events.at(-1)).toMatchObject({ threadId: thread, type: 'changes.updated', payload: { files: 3 } });
    expect(JSON.stringify(c.events)).not.toMatch(/cart|tax/);
    expect(c.repo.listThreadSummaries()[0]).toMatchObject({ changedFiles: 3 });
  });

  it('comes together from several agents, against the first text of each file', async () => {
    const run = await openRun(c, thread, shop);
    await suggest(run, 'claude', { 'src/cart.js': { old: 'two', text: '2' } }, { messageId: 'a', about: 'First.' });
    await suggest(run, 'grok', { 'src/cart.js': { old: '2', text: 'zwei' } }, { messageId: 'b', about: 'Second.' });
    await suggest(run, 'claude', { 'src/cart.js': { old: 'six', text: '6' } }, { messageId: 'c' });
    expect(run.changed()).toEqual([
      { path: 'src/cart.js', kind: 'changed', by: [{ agent: 'grok', messageId: 'b' }, { agent: 'claude', messageId: 'c' }], findings: [] },
    ]);
    const file = fileOf(openSet(c, thread), 'src/cart.js');
    expect(file.by.find((by) => by.agent === 'claude')!.about).toBe('First.');
    expect(file).toMatchObject({ added: 2, removed: 2 });
    await suggest(run, 'grok', { 'src/cart.js': { old: 'zwei', text: 'two' } });
    await suggest(run, 'grok', { 'src/cart.js': { old: '6', text: 'six' } });
    // Everything is as it was, so there is nothing left to look at.
    expect(c.service.list(thread)).toEqual([]);
    expect(c.events.at(-1)!.payload).toEqual({ files: 0 });
    await run.close();
  });

  it('can be written by several agents at the same time', async () => {
    const run = await openRun(c, thread, shop);
    const results = await Promise.all([
      suggest(run, 'claude', { 'src/cart.js': { old: 'one', text: '1' } }),
      suggest(run, 'grok', { 'src/cart.js': { old: 'six', text: '6' } }),
      suggest(run, 'antigravity', { 'a.js': 'a\n' }),
    ]);
    expect(results.flatMap((result) => result.failed)).toEqual([]);
    expect(readFiles(run.dir!)['src/cart.js']).toBe('1\ntwo\nthree\nfour\nfive\n6\n');
    await run.close();
  });

  it('is asked for once more when a block does not fit, and only then', async () => {
    const run = await openRun(c, thread, shop);
    const turn = run.startTurn({ messageId: 'm', agent: 'claude', changes: true, asText: false, may: () => true });
    const first = turn.take(blocksFor(turn.rules, { 'src/cart.js': { old: 'missing', text: 'x' }, 'b.js': 'b\n' }));
    expect(first.shown).toBe('I suggest this.');
    expect(first.followUp!.projectText).toContain('three');
    expect(first.followUp!.prompt).not.toContain('three');
    const second = turn.take(blocksFor(turn.rules, { 'src/cart.js': { old: 'two', text: '2' }, 'src/total.js': { old: 'nothing', text: 'x' } }));
    expect(second.followUp).toBeNull();
    expect(readFiles(run.dir!)).toEqual(FILES);
    const result = await turn.commit();
    expect(result.changed.sort()).toEqual(['b.js', 'src/cart.js']);
    expect(result.failed).toEqual([{ path: 'src/total.js', why: 'old_text_missing' }]);
    expect(result.activity[0]).toEqual({ kind: 'change_file', detail: 'src/total.js', outcome: 'failed' });
    await run.close();
  });

  it('may repeat a file in the next round, or go on with it', async () => {
    const run = await openRun(c, thread, shop);
    const wrong = { 'src/total.js': { old: 'nothing', text: 'x' } };
    for (const second of [{ old: 'two', text: '2' }, { old: '2', text: 'two and a half' }]) {
      const turn = run.startTurn({ messageId: 'm', agent: 'claude', changes: true, asText: false, may: () => false });
      turn.take(blocksFor(turn.rules, { 'src/cart.js': { old: 'two', text: '2' }, ...wrong }));
      turn.take(blocksFor(turn.rules, { 'src/cart.js': second }));
      expect(await turn.commit()).toMatchObject({ problem: 'not_allowed' });
      const real = run.startTurn({ messageId: 'n', agent: 'claude', changes: true, asText: false, may: () => true });
      real.take(blocksFor(real.rules, { 'src/cart.js': { old: 'two', text: '2' }, ...wrong }));
      real.take(blocksFor(real.rules, { 'src/cart.js': second }));
      const result = await real.commit();
      expect(result.changed).toEqual(['src/cart.js']);
      expect(readFiles(run.dir!)['src/cart.js']).toContain(second.text);
      await suggest(run, 'claude', { 'src/cart.js': { old: second.text, text: 'two' } });
    }
    await run.close();
  });

  it('gives an agent without file tools the files that it asks for, once', async () => {
    const run = await openRun(c, thread, shop);
    const turn = run.startTurn({ messageId: 'm', agent: 'codex', changes: false, asText: true, may: () => true });
    const mark = /@@\w+/.exec(turn.rules)![0];
    expect(turn.show(`Text\n${mark} OPEN src/cart.js\n`)).toBe('Text\n');
    expect(turn.take(`${mark} OPEN src/cart.js\n`).followUp!.projectText).toContain('four');
    expect(turn.take(`${mark} OPEN old.html\n`).followUp).toBeNull();
    expect(await turn.commit()).toEqual({ changed: [], failed: [], activity: [], problem: null });
    const reads = run.startTurn({ messageId: 'n', agent: 'codex', changes: false, asText: true, may: () => true });
    reads.take(blocksFor(reads.rules, { 'x.js': 'x\n' }));
    expect(await reads.commit()).toMatchObject({ changed: [], problem: 'not_allowed' });
    await run.close();
  });

  it('places nothing once the agent may not, or once the conversation is being deleted', async () => {
    const run = await openRun(c, thread, shop);
    expect(await suggest(run, 'claude', { 'x.js': 'x\n' }, { may: () => false })).toMatchObject({ problem: 'not_allowed', activity: [] });
    c.deleting.add(thread);
    expect(await suggest(run, 'claude', { 'x.js': 'x\n' })).toMatchObject({ problem: 'not_allowed' });
    expect(c.service.list(thread)).toEqual([]);
    await run.close();
  });

  it('is not placed at all when it would be more than a set can hold', async () => {
    const run = await openRun(c, thread, shop);
    const files = (from: number, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`n${from + i}.js`, 'x\n']));
    expect(await suggest(run, 'claude', files(0, CHANGE_LIMITS.files))).toMatchObject({ problem: null });
    expect(await suggest(run, 'claude', { 'more.js': 'x\n', 'src/total.js': null })).toEqual({
      changed: [], failed: [], activity: [], problem: 'too_many',
    });
    expect(await suggest(run, 'claude', files(500, CHANGE_LIMITS.blocks + 1))).toMatchObject({ problem: 'too_many' });
    expect(openSet(c, thread).files).toHaveLength(CHANGE_LIMITS.files);
    expect(readFiles(run.dir!)['src/total.js']).toBe(FILES['src/total.js']);
    await run.close();

    const other = c.repo.createThread().id;
    const big = `${'x'.repeat(99)}\n`.repeat(CHANGE_LIMITS.textBytes / 300);
    expect(await runWith(c, other, shop, { '1.txt': big, '2.txt': big })).toMatchObject({ problem: null });
    expect(await runWith(c, other, shop, { '3.txt': `${big}${big.slice(0, 1000)}` })).toMatchObject({ problem: 'too_many' });
  });

  it('is neither saved nor shown when the copy cannot be written', async () => {
    const run = await openRun(c, thread, shop);
    await suggest(run, 'claude', { 'src/cart.js': { old: 'two', text: '2' } });
    const before = [readFiles(run.dir!), c.service.list(thread)];
    const { writeFileSync } = fs;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, text, options) => {
      if (text === 'full\n') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      writeFileSync(file, text, options);
    });
    expect(await suggest(run, 'claude', { 'src/cart.js': { old: '2', text: 'zwei' }, 'src/total.js': null, 'z.js': 'full\n' })).toMatchObject({
      changed: [], problem: 'failed',
    });
    expect([readFiles(run.dir!), c.service.list(thread)]).toEqual(before);
    await run.close();
  });

  it('is placed without a new file that has the name of an empty folder', async () => {
    fs.mkdirSync(path.join(shop.path, 'docs'));
    expect(await runWith(c, thread, shop, { docs: 'text\n', 'b.md': 'b\n' })).toMatchObject({
      changed: ['b.md'], failed: [{ path: 'docs', why: 'not_a_file' }], problem: null,
    });
    expect(c.warnings).toEqual([]);
  });

  it('never shows files as moved that only look alike by name', async () => {
    await runWith(c, thread, shop, { 'old.html': null, 'pages/old.html': '<p>old</p>\n', 'copy.html': '<p>old</p>\n' });
    const set = openSet(c, thread);
    expect(set.files.map((file) => [file.path, file.movedWith])).toEqual([
      ['copy.html', 'old.html'], ['old.html', 'copy.html'], ['pages/old.html', null],
    ]);
  });
});

describe('what a reviewer says', () => {
  const material = (run: Awaited<ReturnType<typeof openRun>>, agent: 'claude' | 'grok' | 'antigravity') =>
    run.material({ agent, asText: false, wanted: [], mentionedIn: '', maxChars: 60_000 }).whole;
  const cart = () => fileOf(openSet(c, thread), 'src/cart.js');

  it('stays with the file until somebody who read the new version says that it is solved', async () => {
    const run = await openRun(c, thread, shop);
    await suggest(run, 'claude', { 'src/cart.js': { old: 'two', text: '2' }, 'a.js': 'a\n' });
    const first = material(run, 'grok');
    expect(first.map((ref) => ref.path)).toEqual(['a.js', 'src/cart.js']);
    run.recordCheck({ agent: 'grok', whole: first, found: [{ path: './src/cart.js', problem: 'Tax twice.' }], solved: [] });
    expect(cart()).toMatchObject({ checkedBy: [], findings: [{ agent: 'grok', problem: 'Tax twice.', state: 'open', solvedBy: null }] });
    expect(fileOf(openSet(c, thread), 'a.js')).toMatchObject({ checkedBy: ['grok'], findings: [] });

    // The same version cannot solve it, and neither can the agent who wrote it.
    run.recordCheck({ agent: 'antigravity', whole: first, found: [], solved: ['src/cart.js'] });
    expect(cart().findings[0]!.state).toBe('open');
    await suggest(run, 'claude', { 'src/cart.js': { old: '2', text: 'zwei' } });
    expect(cart()).toMatchObject({ checkedBy: [], findings: [{ state: 'changed' }] });
    expect(run.changed().find((file) => file.path === 'src/cart.js')!.findings).toEqual([{ agent: 'grok', problem: 'Tax twice.', earlier: true }]);
    run.recordCheck({ agent: 'claude', whole: material(run, 'claude'), found: [], solved: ['src/cart.js'] });
    run.recordCheck({ agent: 'grok', whole: first, found: [], solved: ['src/cart.js'] });
    expect(cart()).toMatchObject({ checkedBy: [], findings: [{ state: 'changed' }] });

    run.recordCheck({ agent: 'antigravity', whole: material(run, 'antigravity'), found: [], solved: [`${run.dir}/src/cart.js`] });
    expect(cart()).toMatchObject({ checkedBy: ['antigravity'], findings: [{ state: 'solved', solvedBy: 'antigravity' }] });
    expect(run.changed().find((file) => file.path === 'src/cart.js')!.findings).toEqual([]);
    await run.close();
  });

  it('is kept as a problem also when the file was not sent whole, but not as a check', async () => {
    const run = await openRun(c, thread, shop);
    await suggest(run, 'claude', { 'src/cart.js': { old: 'two', text: '2' } });
    const none: FileRef[] = [];
    run.recordCheck({ agent: 'grok', whole: none, found: [{ path: 'src/cart.js', problem: 'Odd.' }, { path: 'nowhere.js', problem: 'x' }], solved: [] });
    run.recordCheck({ agent: 'antigravity', whole: none, found: [], solved: [] });
    expect(cart()).toMatchObject({ checkedBy: [], findings: [{ agent: 'grok', state: 'open' }] });
    await run.close();
  });
});

describe('waiting changes at the start of the next run', () => {
  it('are joined with what the owner did meanwhile, and have to be looked at again', async () => {
    await runWith(c, thread, shop, { 'src/cart.js': { old: 'two', text: '2' }, 'old.html': null, 'a.js': 'a\n', 'src/total.js': { old: 'const total = 1;', text: 'const total = 2;' } });
    good(c, openSet(c, thread));
    // Two of the changes were made by hand, one file was changed at another place.
    writeFiles(shop.path, { 'old.html': null, 'src/total.js': 'const total = 2;\n', 'src/cart.js': FILES['src/cart.js'].replace('six', '6') });
    const run = await openRun(c, thread, shop);
    const both = 'one\n2\nthree\nfour\nfive\n6\n';
    expect(readFiles(run.dir!)).toEqual({ 'src/cart.js': both, 'src/total.js': 'const total = 2;\n', 'a.js': 'a\n' });
    const set = openSet(c, thread);
    expect(set.files.map((file) => [file.path, file.state, file.seen])).toEqual([['a.js', 'ok', true], ['src/cart.js', 'joined', false]]);
    expect(c.service.rows(set.id, 'src/cart.js', 0).rows.filter((row) => row.kind !== 'same').map((row) => row.text)).toEqual(['two', '2']);
    await run.close();
  });

  it('show the version of the owner where both changed the same lines, and an agent can do it again', async () => {
    await runWith(c, thread, shop, { 'src/cart.js': { old: 'two', text: '2' } });
    const mine = FILES['src/cart.js'].replace('two', 'TWO');
    writeFiles(shop.path, { 'src/cart.js': mine });
    const run = await openRun(c, thread, shop);
    expect(readFiles(run.dir!)['src/cart.js']).toBe(mine);
    const set = openSet(c, thread);
    expect(fileOf(set, 'src/cart.js')).toMatchObject({ state: 'clash', problem: 'same_lines' });
    expect(run.changed()).toEqual([]);
    const { digest } = fileOf(set, 'src/cart.js');
    expect(await refusal(() => c.service.look(set.id, { path: 'src/cart.js', digest, keep: true }))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'src/cart.js': 'same_lines' },
    });
    await suggest(run, 'claude', { 'src/cart.js': { old: 'TWO', text: 'TWO and 2' } });
    expect(fileOf(openSet(c, thread), 'src/cart.js')).toMatchObject({ state: 'ok', problem: null, seen: false });
    await run.close();
    const now = openSet(c, thread);
    await c.service.apply(now.id, good(c, now));
    expect(readFiles(shop.path)['src/cart.js']).toBe(mine.replace('TWO', 'TWO and 2'));
  });

  it.each([
    ['a key', (file: string) => fs.writeFileSync(file, `one\ntwo\n// ${'gh' + 'p_'}${'a1B2'.repeat(9)}\n`), 'secret_text'],
    ['a link', (file: string) => { fs.rmSync(file); fs.symlinkSync('/etc/hosts', file); }, 'link'],
    ['too much text', (file: string) => fs.writeFileSync(file, 'x'.repeat(CHANGE_LIMITS.fileBytes + 1)), 'too_big'],
    ['other data', (file: string) => fs.writeFileSync(file, Buffer.from([0, 1, 2])), 'not_text'],
    ['nothing', (file: string) => fs.rmSync(file), 'gone'],
  ])('can only be left out when the file now holds %s', async (_what, spoil, why) => {
    await runWith(c, thread, shop, { 'src/cart.js': { old: 'two', text: '2' } });
    const file = path.join(shop.path, 'src/cart.js');
    spoil(file);
    const content = () => (fs.existsSync(file) ? fs.readFileSync(file, 'latin1') : null);
    const real = content();
    const run = await openRun(c, thread, shop);
    expect(fs.existsSync(path.join(run.dir!, 'src/cart.js'))).toBe(false);
    const set = openSet(c, thread);
    expect(fileOf(set, 'src/cart.js')).toMatchObject({ state: 'clash', problem: why });
    const said = run.material({ agent: 'codex', asText: true, wanted: ['src/cart.js'], mentionedIn: 'src/cart.js', maxChars: 60_000 });
    expect(said.whole).toEqual([]);
    expect(said.text).not.toContain('a1B2');
    await run.close();
    const { digest } = fileOf(set, 'src/cart.js');
    expect(await refusal(c.service.apply(set.id, [{ path: 'src/cart.js', digest }]))).toMatchObject({ files: { 'src/cart.js': why } });
    expect(fileOf(c.service.look(set.id, { path: 'src/cart.js', digest, keep: false }), 'src/cart.js').leftOut).toBe(true);
    expect(content() === real).toBe(true);
  });

  it.each([
    ['a file cannot be opened just then', 'open', () => true],
    ['a file cannot be opened only while the folder is copied', 'open', (times: number) => times === 1],
    ['a folder cannot be opened just then', 'readdir', () => true],
  ] as const)('stay as they are when %s', async (_name, call, fails) => {
    await runWith(c, thread, shop, { 'src/cart.js': { old: 'two', text: '2' }, 'src/total.js': null });
    const before = openSet(c, thread);
    const real = fsp[call].bind(fsp) as (...args: unknown[]) => Promise<never>;
    const times = new Map<string, number>();
    const spy = vi.spyOn(fsp, call).mockImplementation(async (...args: unknown[]) => {
      const name = String(args[0]);
      times.set(name, (times.get(name) ?? 0) + 1);
      if (name.startsWith(path.join(shop.path, 'src')) && fails(times.get(name)!)) {
        throw Object.assign(new Error('busy'), { code: 'EACCES' });
      }
      return real(...args);
    });
    const run = await openRun(c, thread, shop);
    spy.mockRestore();
    expect(openSet(c, thread).files).toEqual(before.files);
    // The agents find the waiting changes, although the files they belong to were not copied.
    expect(readFiles(run.dir!)).toEqual({ 'old.html': FILES['old.html'], 'src/cart.js': FILES['src/cart.js'].replace('two', '2') });
    await run.close();
    await c.service.apply(before.id, good(c, openSet(c, thread)));
    expect(readFiles(shop.path)).toEqual({ 'old.html': FILES['old.html'], 'src/cart.js': FILES['src/cart.js'].replace('two', '2') });
  });

  it('clash with a name that the owner has used meanwhile', async () => {
    await runWith(c, thread, shop, { 'src/new.js': 'new\n', 'lib/x.js': 'x\n', 'notes.md': 'n\n' });
    writeFiles(shop.path, { 'src/New.js': 'mine\n', lib: 'a file\n', 'notes.md': 'my own\n' });
    const run = await openRun(c, thread, shop);
    expect(Object.fromEntries(openSet(c, thread).files.map((file) => [file.path, file.problem]))).toEqual({
      'lib/x.js': 'not_a_file', 'notes.md': 'already_there', 'src/new.js': 'same_name',
    });
    expect(readFiles(run.dir!)).toEqual(readFiles(shop.path));
    await run.close();
  });

  it('do not bring back what the owner left out', async () => {
    await runWith(c, thread, shop, { 'src/cart.js': { old: 'two', text: '2' }, 'a.js': 'a\n' });
    const set = openSet(c, thread);
    const { digest } = fileOf(set, 'src/cart.js');
    c.service.look(set.id, { path: 'src/cart.js', digest, keep: false });
    const run = await openRun(c, thread, shop);
    expect(readFiles(run.dir!)).toEqual({ ...FILES, 'a.js': 'a\n' });
    // The same suggestion once more is a new one: the owner has not agreed to it.
    await suggest(run, 'grok', { 'src/cart.js': { old: 'two', text: '2' } });
    expect(fileOf(openSet(c, thread), 'src/cart.js')).toMatchObject({ digest, seen: false, leftOut: false, by: [{ agent: 'grok' }] });
    await run.close();
  });
});

describe('the owner decides while agents work', () => {
  it('and the agents go on without what was left out, or thrown away', async () => {
    const run = await openRun(c, thread, shop);
    await suggest(run, 'claude', { 'src/cart.js': { old: 'two', text: '2' }, 'a.js': 'a\n' });
    let set = openSet(c, thread);
    expect(set.blocked).toBe('working');
    const { digest } = fileOf(set, 'src/cart.js');
    c.service.look(set.id, { path: 'src/cart.js', digest, keep: false });
    expect(readFiles(run.dir!)).toEqual({ ...FILES, 'a.js': 'a\n' });
    c.service.look(set.id, { path: 'src/cart.js', digest, keep: true });
    expect(readFiles(run.dir!)['src/cart.js']).toContain('\n2\n');
    expect(c.service.discard(set.id)).toEqual([]);
    expect(readFiles(run.dir!)).toEqual(FILES);
    await suggest(run, 'grok', { 'src/cart.js': { old: 'six', text: '6' } });
    set = openSet(c, thread);
    expect(fileOf(set, 'src/cart.js')).toMatchObject({ added: 1, removed: 1, by: [{ agent: 'grok' }] });
    expect(await refusal(c.service.apply(set.id, good(c, set)))).toEqual({ code: 'RUN_CONFLICT' });
    await run.close();
    expect(openSet(c, thread).blocked).toBeNull();
    expect(c.events.at(-1)!.type).toBe('changes.updated');
  });

  it('and the agents keep the files of the owner where both changed the same lines', async () => {
    await runWith(c, thread, shop, { 'src/cart.js': { old: 'two', text: '2' }, 'a.js': 'a\n' });
    const now = { ...FILES, 'src/cart.js': FILES['src/cart.js'].replace('two', 'zwei'), 'a.js': 'mine\n' };
    writeFiles(shop.path, now);
    const run = await openRun(c, thread, shop);
    const set = openSet(c, thread);
    expect(set.files.map((file) => file.state)).toEqual(['clash', 'clash']);
    expect(readFiles(run.dir!)).toEqual(now);
    const { digest } = fileOf(set, 'src/cart.js');
    c.service.look(set.id, { path: 'src/cart.js', digest, keep: false });
    expect(readFiles(run.dir!)).toEqual(now);
    c.service.discard(set.id);
    expect(readFiles(run.dir!)).toEqual(now);
    await run.close();
  });
});

describe('changes to another folder', () => {
  it('have to be decided first, unless all of them were left out', async () => {
    const other = addProject(c, 'blog', { 'a.md': 'a\n' });
    await runWith(c, thread, shop, { 'a.js': 'a\n' });
    c.service.assertMayUse(thread, shop);
    expect(await refusal(() => c.service.assertMayUse(thread, other))).toEqual({ code: 'CHANGES_WAITING' });
    expect((await openRun(c, thread, other)).problem).toBe('failed');
    const set = openSet(c, thread);
    c.service.look(set.id, { path: 'a.js', digest: set.files[0]!.digest, keep: false });
    c.service.assertMayUse(thread, other);
    await runWith(c, thread, other, { 'b.md': 'b\n' });
    expect(c.service.list(thread).map((s) => [s.folder, s.files.map((file) => file.path)])).toEqual([['blog', ['b.md']]]);
  });
});
