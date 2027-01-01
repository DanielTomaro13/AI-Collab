import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeStore, type StoredFile } from '../src/server/changes/store.js';
import type { BroughtFile, ChangeResult } from '../src/server/changes/types.js';
import type { ProjectRecord } from '../src/server/db/repo.js';
import { CHANGE_LIMITS, type NotCopied, type Tried } from '../src/shared/changes.js';
import type { ProviderId } from '../src/shared/types.js';
import {
  addProject, fileOf, good, makeRoot, openChanges, openRun, openSet, readFiles, refusal, runWith, script, writeFiles, type Changes,
} from './changes-harness.js';

/** Changes that were found in the copy of a project in a workspace: onto the card, and what the owner decides about them. */

/** A key that no service ever gave out, put together here so that no scanner finds it in this file. */
const KEY = ['AK', 'IA', 'Q7ZD2MWX4KRT9BNC'].join('');
const INSIDE = '/work/shop';
const FILES = {
  'src/cart.js': 'one\ntwo\nthree\nfour\nfive\nsix\n',
  'price.js': 'tax=1\n',
  'old.html': '<p>old</p>\n',
  'mine.txt': 'my own\n',
};
const CART = FILES['src/cart.js'].replace('two', '2');
const NOT_COPIED: NotCopied = { files: [{ path: '.env', why: 'secret_name' }], counts: { secret_name: 1 } };
const TRIED: Tried = { command: 'npm test', end: 'well', code: null, at: 5, isAfter: true, others: 0 };
const never = new AbortController().signal;
const nothing = { changed: [], failed: [], activity: [], problem: null };

let c: Changes;
let shop: ProjectRecord;
let thread = '';
beforeEach(() => {
  c = openChanges(makeRoot());
  shop = addProject(c, 'shop', FILES);
  thread = c.repo.createThread({ title: 'Fix the cart' }).id;
  putIn();
});
afterEach(() => {
  vi.restoreAllMocks();
  if (!c.db.isClosed) c.db.close();
  fs.rmSync(c.root, { recursive: true, force: true });
});

const sha = (text: string | null): string => (text === null ? '' : crypto.createHash('sha256').update(text).digest('hex'));

/** The rows of a project that is in the workspace, as another part of the app writes them. */
function putIn(threadId = thread, project = shop, files: Record<string, string> = FILES): void {
  c.db.run(
    `INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at, suggests, inside, nr)
     VALUES (?, ?, ?, ?, 'in', 1, 1, 'shop', 1)`,
    threadId, project.id, project.path, project.name,
  );
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    c.db.run(
      'INSERT INTO machine_project_files (thread_id, path, from_nr, digest, bytes, mode, at, stamp) VALUES (?, ?, 1, ?, ?, 420, ?, ?)',
      threadId, name, sha(text), text.length, at, 'then',
    );
    at += text.length;
  }
}
/** The base that counts now, or the one of an earlier number. */
function base(nr = 1000): Record<string, string | null> {
  const rows = c.db.all<{ path: string; digest: string | null }>(
    'SELECT path, digest FROM machine_project_files WHERE thread_id = ? AND from_nr <= ? AND (to_nr IS NULL OR to_nr > ?) ORDER BY path', thread, nr, nr,
  );
  return Object.fromEntries(rows.map((row) => [row.path, row.digest]));
}
const BASE = Object.fromEntries(Object.entries(FILES).map(([name, text]) => [name, sha(text)]).sort());
const number = () => Number(c.db.get<{ nr: number }>('SELECT nr FROM machine_projects WHERE thread_id = ?', thread)!.nr);
const fates = () =>
  Object.fromEntries(
    c.db.all<{ path: string; fate: string }>('SELECT path, fate FROM machine_project_versions WHERE thread_id = ? ORDER BY path, seen_at', thread).map((row) => [row.path, row.fate]),
  );

let clock = 0;
/** What was found there, by path. Against the base of the start, unless the old text is given. */
function found(files: Record<string, string | null>, before: Record<string, string | null> = FILES, agents: ProviderId[] = ['claude']): BroughtFile[] {
  return Object.entries(files).map(([name, after]) => {
    const old = before[name] ?? null;
    clock += 1;
    c.db.run(
      `INSERT OR IGNORE INTO machine_project_versions (thread_id, path, digest, by_json, fate, bytes, at, seen_at) VALUES (?, ?, ?, '[]', 'offered', ?, ?, ?)`,
      thread, name, sha(after), after?.length ?? 0, after === null ? null : 10_000 + clock, clock,
    );
    return {
      path: name, before: old, after, mode: old === null ? null : 0o644, baseDigest: sha(old), insideDigest: sha(after),
      by: agents.map((agent) => ({ agent, messageId: `message of ${agent}` })),
    };
  });
}
let runs = 0;
type Bring = Partial<Parameters<Changes['service']['bringBack']>[0]>;
const bring = (files: BroughtFile[], o: Bring = {}): Promise<ChangeResult> =>
  c.service.bringBack({
    threadId: thread, runId: `answer-${(runs += 1)}`, project: shop, files, same: [], inside: INSIDE, notCopied: NOT_COPIED, tried: null,
    signal: never, may: () => true, ...o,
  });
const bringAll = (files: Record<string, string | null>, o: Bring = {}) => bring(found(files), o);
const why = (result: ChangeResult) => Object.fromEntries(result.failed.map((file) => [file.path, file.why]));
const rows = (threadId = thread): Record<string, StoredFile> => {
  const store = new ChangeStore(c.db);
  const set = store.openSet(threadId);
  return Object.fromEntries((set ? store.files(set.id) : []).map((file) => [file.path, file]));
};
const digests = () => Object.fromEntries(Object.entries(rows()).map(([name, row]) => [name, [row.baseDigest, row.insideDigest]]));
const folder = () => readFiles(shop.path);
const setCount = () => Number(c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM change_sets')!.n);

describe('what was found in a workspace', () => {
  it('waits on the card with everything that the owner needs, and changes nothing in the folder', async () => {
    const files = found({ 'src/cart.js': CART, 'lib/new.js': 'new\n', 'old.html': null }, FILES, ['claude', 'grok']);
    const result = await bring(files, { runId: 'answer', tried: TRIED });
    expect(result).toEqual({
      changed: ['src/cart.js', 'lib/new.js', 'old.html'],
      failed: [],
      activity: ['src/cart.js', 'lib/new.js', 'old.html'].map((detail) => ({ kind: 'change_file', detail, outcome: 'used' })),
      problem: null,
    });
    const set = openSet(c, thread);
    expect(set).toMatchObject({ runId: 'answer', folder: 'shop', blocked: null, notCopied: NOT_COPIED, workspace: { tried: TRIED } });
    const by = [{ agent: 'claude', about: '', messageId: 'message of claude' }, { agent: 'grok', about: '', messageId: 'message of grok' }];
    expect(set.files.map(({ path: name, kind, added, removed, seen, state }) => [name, kind, added, removed, seen, state])).toEqual([
      ['lib/new.js', 'new', 1, 0, false, 'ok'], ['old.html', 'deleted', 0, 1, false, 'ok'], ['src/cart.js', 'changed', 1, 1, false, 'ok'],
    ]);
    for (const file of set.files) expect(file.by).toEqual(by);
    expect(digests()).toEqual({
      'lib/new.js': ['', sha('new\n')], 'old.html': [sha(FILES['old.html']), ''], 'src/cart.js': [sha(FILES['src/cart.js']), sha(CART)],
    });
    expect(folder()).toEqual(FILES);
    expect(c.service.waitingFrom(thread, 'answer')).toBe(3);
    expect(c.events.at(-1)).toMatchObject({ threadId: thread, type: 'changes.updated', payload: { files: 3 } });
  });

  it.each<[string, string, string]>([
    ['leads out of the folder', '../outside.js', 'outside'],
    ['leads out of the folder on a way', 'src/../../outside.js', 'outside'],
    ['is a path of the whole Mac', '/outside.js', 'outside'],
    ['begins with a dot', '.hidden/run.js', 'protected'],
    ['begins with a dot', 'src/.profile', 'protected'],
    ['holds passwords', '.env', 'secret_name'],
    ['is set up for agents', '.claude/settings.json', 'agent_settings'],
    ['is filled by a tool', 'node_modules/a/index.js', 'tool_folder'],
    ['belongs to Git', '.git/hooks/pre-commit', 'tool_folder'],
    ['cannot be shown', 'src/a\u202ejs.b', 'bad_name'],
    ['differs from another one only in letter case', 'SRC/new.js', 'same_name'],
  ])('is not taken when its name %s: %s', async (_, name, reason) => {
    writeFiles(c.root, { 'outside.js': 'mine\n' });
    const opened = vi.spyOn(fs.promises, 'readdir');
    // Also when it is said to have been there before, and also when it is only to be deleted.
    const texts: Array<[string | null, string | null]> = [[null, 'x\n'], ['mine\n', 'x\n'], ['mine\n', null]];
    for (const [before, after] of texts) {
      if (reason === 'same_name' && before !== null) continue;
      const result = await bring([{ ...found({ 'a.js': 'x\n' })[0]!, path: name, before, after }, ...found({ 'price.js': 'tax=2\n' })]);
      expect(why(result), JSON.stringify([before, after])).toEqual({ [name]: reason });
      expect(Object.keys(rows())).toEqual(['price.js']);
      // No folder is opened for a name that must not be looked for at all.
      if (reason !== 'same_name' && reason !== 'protected') expect(opened).not.toHaveBeenCalled();
      c.service.discard(openSet(c, thread).id);
      c.db.run('DELETE FROM machine_project_versions');
    }
  });

  it('is not taken when its text holds a key, is none, is too long, or names the folder there', async () => {
    const fits = 'x'.repeat(CHANGE_LIMITS.fileBytes);
    const result = await bringAll({
      'key.js': `const key = '${KEY}';\n`,
      'zero.js': 'a\0b',
      'half.js': 'a\ud800b',
      'long.js': `${fits}x`,
      'fits.js': fits,
      'start.js': `cd ${INSIDE} && npm start\n`,
      'config.js': `root = "${INSIDE}/src"\n`,
      'other.js': `${INSIDE}ping, /home${INSIDE}, https://a.example${INSIDE}/x, ${INSIDE}-old\n`,
      'copy.js': `${path.join(c.root, 'copies-sandbox')}/p/r\n`,
    });
    expect(why(result)).toEqual({
      'key.js': 'secret_text', 'zero.js': 'not_text', 'half.js': 'not_text', 'long.js': 'too_big', 'start.js': 'names_copy', 'config.js': 'names_copy',
      'copy.js': 'names_copy',
    });
    expect(result.changed).toEqual(['fits.js', 'other.js']);
    expect(result.activity.filter(({ outcome }) => outcome === 'failed')).toHaveLength(7);
    expect(Object.keys(rows())).toEqual(['fits.js', 'other.js']);
  });

  it('may keep a line that named such a folder before', async () => {
    const text = `cd ${INSIDE}\none\n`;
    writeFiles(shop.path, { 'notes.md': text });
    const [file] = found({ 'notes.md': `${text}two\n` }, { 'notes.md': text });
    expect(await bring([file!])).toMatchObject({ changed: ['notes.md'], failed: [] });
  });

  it('is not taken twice under names that a Mac takes for one, or as a file and a folder', async () => {
    expect(why(await bringAll({ 'New.js': 'a\n', 'new.js': 'b\n', 'part': 'c\n', 'part/x.js': 'd\n' }))).toEqual({ 'new.js': 'same_name', 'part/x.js': 'not_a_file' });
    // Also beside what waits already.
    expect(why(await bringAll({ 'NEW.js': 'e\n', 'other.js': 'f\n' }))).toEqual({ 'NEW.js': 'same_name' });
    expect(Object.keys(rows())).toEqual(['New.js', 'other.js', 'part']);
  });

  it('never says that a file may be started, whatever the workspace says', async () => {
    const [file] = found({ 'run.txt': 'x\n' });
    await bring([{ ...file!, mode: 0o755 }]);
    expect(rows()['run.txt']).toMatchObject({ mode: null, marks: [] });
    fs.chmodSync(path.join(shop.path, 'price.js'), 0o700);
    await bringAll({ 'run.txt': 'x\n', 'price.js': 'tax=2\n' });
    expect(rows()['price.js']).toMatchObject({ mode: 0o700, marks: ['starts_programs'] });
    const set = openSet(c, thread);
    await c.service.apply(set.id, good(c, set));
    expect(fs.statSync(path.join(shop.path, 'run.txt')).mode & 0o111).toBe(0);
  });

  it('is joined with what the owner did meanwhile, or cannot be applied', async () => {
    const mine = { 'src/cart.js': FILES['src/cart.js'].replace('six', '6'), 'price.js': 'tax=3\n', 'new.js': 'mine\n', 'same.js': 'x\n' };
    writeFiles(shop.path, { ...mine, 'old.html': null });
    expect(await bringAll({ 'src/cart.js': CART, 'price.js': 'tax=2\n', 'new.js': 'n\n', 'same.js': 'x\n', 'old.html': '<p>new</p>\n' })).toMatchObject({
      changed: ['src/cart.js', 'price.js', 'new.js', 'old.html'], failed: [],
    });
    const joined = CART.replace('six', '6');
    expect(rows()['src/cart.js']).toMatchObject({ state: 'joined', before: mine['src/cart.js'], after: joined, insideDigest: sha(CART) });
    expect(openSet(c, thread).files.map((file) => [file.path, file.state, file.problem])).toEqual([
      ['new.js', 'clash', 'already_there'], ['old.html', 'clash', 'gone'], ['price.js', 'clash', 'same_lines'], ['src/cart.js', 'joined', null],
    ]);
    // Joined with a key that the owner has there, it does not go anywhere.
    writeFiles(shop.path, { 'src/cart.js': `${FILES['src/cart.js']}${KEY}\n` });
    await bringAll({ 'src/cart.js': CART });
    expect(rows()['src/cart.js']).toMatchObject({ state: 'clash', problem: 'secret_text' });
  });

  it('is not joined to more than one file can hold', async () => {
    const lines = (word: string) => `${word}\n`.repeat(700_000 / (word.length + 1));
    const middle = `${lines('middle')}end\n`;
    writeFiles(shop.path, { 'long.txt': `${lines('mine')}${middle}` });
    const long = `${middle}${lines('theirs')}`;
    await bring(found({ 'long.txt': long }, { 'long.txt': middle }));
    expect(rows()['long.txt']).toMatchObject({ state: 'clash', problem: 'too_big', before: middle, after: long });
  });

  it('waits as it is while the real file cannot be read for a moment', async () => {
    const read = vi.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EIO' }));
    expect(await bringAll({ 'price.js': 'tax=2\n' })).toMatchObject({ changed: ['price.js'], failed: [] });
    read.mockRestore();
    expect(rows()['price.js']).toMatchObject({ state: 'ok', before: 'tax=1\n', after: 'tax=2\n' });
  });
});

describe('nothing comes back', () => {
  const refused = { ...nothing, problem: 'not_allowed' };

  it('once the AI may not any more, also when that changes at the last moment', async () => {
    expect(await bringAll({ 'price.js': 'tax=2\n' }, { may: () => false })).toEqual(refused);
    let asked = 0;
    // The limit is lowered while the files are compared.
    expect(await bringAll({ 'price.js': 'tax=2\n' }, { may: () => (asked += 1) === 1 })).toEqual(refused);
    expect(asked).toBe(2);
    expect(setCount()).toBe(0);
  });

  it('when the folder is closed for changes or taken off the list, also in the middle of it', async () => {
    let asked = 0;
    const close = () => {
      asked += 1;
      if (asked === 1) c.repo.setProjectChanges(shop.id, false);
      return true;
    };
    expect(await bringAll({ 'price.js': 'tax=2\n' }, { may: close })).toEqual(refused);
    expect(await bringAll({ 'price.js': 'tax=2\n' })).toEqual(refused);
    c.repo.deleteProject(shop.id);
    expect(await bringAll({ 'price.js': 'tax=2\n' })).toEqual(refused);
    expect(setCount()).toBe(0);
  });

  it('into a conversation that is being deleted', async () => {
    c.deleting.add(thread);
    expect(await bringAll({ 'price.js': 'tax=2\n' })).toEqual(refused);
    expect(setCount()).toBe(0);
  });

  it('while changes to another folder wait, unless all of them were left out', async () => {
    const blog = addProject(c, 'blog', { 'x.md': 'x\n' });
    await runWith(c, thread, blog, { 'x.md': { old: 'x', text: 'y' } });
    expect(await bringAll({ 'price.js': 'tax=2\n' })).toEqual({ ...nothing, problem: 'failed' });
    const set = openSet(c, thread);
    expect(set.folder).toBe('blog');
    c.service.look(set.id, { path: 'x.md', digest: set.files[0]!.digest, keep: false });
    expect(await bringAll({ 'price.js': 'tax=2\n' })).toMatchObject({ changed: ['price.js'] });
    expect(c.service.list(thread).map((one) => one.folder)).toEqual(['shop']);
  });

  it('when it is more than one card can hold, and what waits stays', async () => {
    await bringAll({ 'price.js': 'tax=2\n' });
    const many = Object.fromEntries(Array.from({ length: CHANGE_LIMITS.files }, (_, i) => [`n${i}.js`, 'x\n']));
    expect(await bringAll(many)).toEqual({ ...nothing, problem: 'too_many' });
    expect(Object.keys(rows())).toEqual(['price.js']);
    const text = 'x'.repeat(1_900_000);
    expect(await bringAll({ 'a.js': text, 'b.js': text, 'c.js': text })).toEqual({ ...nothing, problem: 'too_many' });
    const { 'n0.js': _, ...fits } = many;
    expect(await bringAll(fits)).toMatchObject({ problem: null });
    expect(Object.keys(rows())).toHaveLength(CHANGE_LIMITS.files);
  });

  it('when it is stopped, or when it cannot be saved', async () => {
    const stop = new AbortController();
    stop.abort(new Error('Stopped.'));
    await expect(bringAll({ 'price.js': 'tax=2\n' }, { signal: stop.signal })).rejects.toThrow('Stopped.');
    const later = new AbortController();
    vi.spyOn(fs.promises, 'realpath').mockImplementationOnce((async (file: string) => {
      later.abort(new Error('Stopped.'));
      return file;
    }) as never);
    await expect(bringAll({ 'price.js': 'tax=2\n' }, { signal: later.signal })).rejects.toThrow('Stopped.');
    const files = found({ 'price.js': 'tax=2\n' });
    vi.spyOn(c.db, 'transaction').mockImplementationOnce(() => { throw new Error('database or disk is full'); });
    expect(await bring(files)).toEqual({ ...nothing, problem: 'failed' });
    expect(c.warnings).toHaveLength(1);
    expect(setCount()).toBe(0);
  });
});

describe('the next answer', () => {
  it('leaves a version as the owner left it, and asks for a look at another one', async () => {
    const first = { 'src/cart.js': CART, 'price.js': 'tax=2\n', 'new.js': 'n\n' };
    await bringAll(first, { runId: 'first', tried: TRIED });
    const set = openSet(c, thread);
    good(c, set, ['src/cart.js']);
    c.service.look(set.id, { path: 'price.js', digest: fileOf(set, 'price.js').digest, keep: false });
    // Nothing is new, so the card stays where it is. Only what was tried is said anew.
    expect(await bringAll(first, { runId: 'second' })).toEqual(nothing);
    const same = openSet(c, thread);
    expect(same).toMatchObject({ runId: 'first', workspace: { tried: null } });
    expect(same.files.map((file) => [file.path, file.seen, file.leftOut])).toEqual([['new.js', false, false], ['price.js', true, true], ['src/cart.js', true, false]]);

    const next = { ...first, 'src/cart.js': CART.replace('five', '5'), 'price.js': 'tax=4\n' };
    expect(await bringAll(next, { runId: 'third' })).toMatchObject({ changed: ['src/cart.js', 'price.js'] });
    const other = openSet(c, thread);
    expect(other).toMatchObject({ id: set.id, runId: 'third' });
    expect(other.files.map((file) => [file.path, file.seen, file.leftOut])).toEqual([['new.js', false, false], ['price.js', false, false], ['src/cart.js', false, false]]);
    // What was looked at before says nothing about this text.
    const old = { path: 'src/cart.js', digest: fileOf(set, 'src/cart.js').digest };
    expect(await refusal(c.service.apply(other.id, [old]))).toEqual({ code: 'CHANGES_OUTDATED', files: { 'src/cart.js': 'changed_since' } });
    expect(await refusal(c.service.apply(other.id, [{ path: 'src/cart.js', digest: fileOf(other, 'src/cart.js').digest }]))).toEqual({
      code: 'CHANGES_OUTDATED', files: { 'src/cart.js': 'not_seen' },
    });
    expect(folder()).toEqual(FILES);
  });

  it('always compares with the base, and names everybody who had a part in it', async () => {
    await bring(found({ 'src/cart.js': CART }, FILES, ['claude']));
    await bring(found({ 'src/cart.js': CART.replace('five', '5') }, FILES, ['grok']));
    expect(rows()['src/cart.js']).toMatchObject({
      before: FILES['src/cart.js'], after: CART.replace('five', '5'), added: 2, removed: 2,
      by: [{ agent: 'claude', messageId: 'message of claude' }, { agent: 'grok', messageId: 'message of grok' }],
    });
  });

  it('takes a file off the card that is as it was before, but not what waits there alone', async () => {
    await bringAll({ 'src/cart.js': CART, 'price.js': 'tax=2\n', 'old.html': null, 'mine.txt': 'x\n' });
    const set = openSet(c, thread);
    c.service.look(set.id, { path: 'price.js', digest: fileOf(set, 'price.js').digest, keep: false });
    // This one waits, but it is not in the workspace.
    c.db.run("UPDATE changed_files SET base_digest = NULL, inside_digest = NULL WHERE path = 'mine.txt'");
    expect(await bringAll({ 'old.html': null }, { same: ['src/cart.js', 'price.js', 'mine.txt'] })).toMatchObject({ changed: ['src/cart.js'] });
    expect(digests()).toEqual({ 'mine.txt': [null, null], 'old.html': [sha(FILES['old.html']), ''], 'price.js': [null, null] });
    expect(fileOf(openSet(c, thread), 'price.js').leftOut).toBe(true);
    c.service.discard(openSet(c, thread).id);
    await bringAll({ 'src/cart.js': CART.toUpperCase() });
    expect(await bring([], { same: ['src/cart.js'] })).toMatchObject({ changed: ['src/cart.js'], problem: null });
    expect(setCount()).toBe(0);
    expect(await bring([], { same: ['src/cart.js'], tried: TRIED })).toEqual(nothing);
    expect(setCount()).toBe(0);
  });

  it('takes a file off the card that does not fit any more and is as it was before in the workspace', async () => {
    await bringAll({ 'price.js': 'tax=2\n', 'new.js': 'n\n' });
    writeFiles(shop.path, { 'price.js': 'tax=3\n' });
    await bringAll({ 'price.js': 'tax=2\n', 'new.js': 'n\n' });
    expect(rows()['price.js']).toMatchObject({ state: 'clash' });
    expect(await bring([], { same: ['price.js'] })).toMatchObject({ changed: ['price.js'] });
    expect(Object.keys(rows())).toEqual(['new.js']);
  });

  it('takes a file off the card that the owner has changed in the same way', async () => {
    await bringAll({ 'price.js': 'tax=2\n', 'new.js': 'n\n' });
    writeFiles(shop.path, { 'price.js': 'tax=2\n' });
    await bringAll({ 'price.js': 'tax=2\n', 'new.js': 'n\n' });
    expect(Object.keys(rows())).toEqual(['new.js']);
  });

  it('leaves an older version on the card when the new one cannot come', async () => {
    await bringAll({ 'price.js': 'tax=2\n' });
    expect(why(await bringAll({ 'price.js': `tax='${KEY}'\n` }))).toEqual({ 'price.js': 'secret_text' });
    expect(rows()['price.js']).toMatchObject({ after: 'tax=2\n', insideDigest: sha('tax=2\n') });
  });

  it('does not take back what the owner decides while the files are compared', async () => {
    const files = { 'price.js': 'tax=2\n', 'src/cart.js': CART };
    await bringAll(files);
    const set = openSet(c, thread);
    let isFirst = true;
    const may = (then: () => void) => () => {
      if (isFirst) then();
      isFirst = false;
      return true;
    };
    await bringAll(files, { may: may(() => void c.service.look(set.id, { path: 'price.js', digest: fileOf(set, 'price.js').digest, keep: false })) });
    expect(fileOf(openSet(c, thread), 'price.js').leftOut).toBe(true);
    isFirst = true;
    expect(await bringAll(files, { may: may(() => void c.service.discard(set.id)) })).toEqual(nothing);
    expect(setCount()).toBe(0);
  });
});

describe('a decision of the owner', () => {
  const apply = async (names?: string[]): Promise<string> => {
    const set = openSet(c, thread);
    await c.service.apply(set.id, good(c, set, names));
    return set.id;
  };

  it('to apply moves the base, and undoing moves it back', async () => {
    fs.chmodSync(path.join(shop.path, 'src/cart.js'), 0o755);
    await bringAll({ 'src/cart.js': CART, 'new.js': 'n\n', 'old.html': null });
    expect([number(), base()]).toEqual([1, BASE]);
    const id = await apply();
    const { 'old.html': _, ...left } = BASE;
    expect([number(), base()]).toEqual([2, { ...left, 'new.js': sha('n\n'), 'src/cart.js': sha(CART) }]);
    expect(base(1)).toEqual(BASE);
    expect(c.db.all("SELECT path, bytes, mode, stamp, why FROM machine_project_files WHERE from_nr = 2 ORDER BY path")).toEqual([
      { path: 'new.js', bytes: 2, mode: 0o644, stamp: null, why: null }, { path: 'src/cart.js', bytes: CART.length, mode: 0o755, stamp: null, why: null },
    ]);
    expect(c.db.get("SELECT f.at = v.at AS same FROM machine_project_files f JOIN machine_project_versions v USING (thread_id, path, digest) WHERE path = 'new.js'")).toEqual({ same: 1 });
    expect(fates()).toEqual({ 'new.js': 'offered', 'old.html': 'offered', 'src/cart.js': 'offered' });

    await c.service.undo(id);
    expect(folder()).toEqual(FILES);
    expect([number(), base(), base(2)['new.js']]).toEqual([3, BASE, sha('n\n')]);
    expect(fates()).toEqual({ 'new.js': 'no', 'old.html': 'no', 'src/cart.js': 'no' });
    // Exactly this does not come again by itself.
    expect(await bringAll({ 'src/cart.js': CART, 'new.js': 'n\n' })).toEqual(nothing);
    expect(await bringAll({ 'src/cart.js': CART.replace('five', '5') })).toMatchObject({ changed: ['src/cart.js'] });
  });

  it('counts for exactly the files that were chosen', async () => {
    await bringAll({ 'src/cart.js': CART, 'price.js': 'tax=2\n' });
    await apply(['price.js']);
    expect([number(), base()]).toEqual([2, { ...BASE, 'price.js': sha('tax=2\n') }]);
    expect(fates()).toEqual({ 'price.js': 'offered', 'src/cart.js': 'offered' });
    expect(digests()).toEqual({ 'src/cart.js': [sha(FILES['src/cart.js']), sha(CART)] });
  });

  it('to leave out, or to throw away, says that this version is not wanted', async () => {
    await bringAll({ 'src/cart.js': CART, 'price.js': 'tax=2\n' });
    const set = openSet(c, thread);
    c.service.look(set.id, { path: 'price.js', digest: fileOf(set, 'price.js').digest, keep: false });
    expect(fates()).toEqual({ 'price.js': 'offered', 'src/cart.js': 'offered' });
    // With the other one applied, nothing is left to decide about it.
    await apply(['src/cart.js']);
    expect(fates()).toEqual({ 'price.js': 'no', 'src/cart.js': 'offered' });
    await bringAll({ 'old.html': null });
    c.service.discard(openSet(c, thread).id);
    expect(fates()).toEqual({ 'old.html': 'no', 'price.js': 'no', 'src/cart.js': 'offered' });
    expect([number(), base()['old.html']]).toEqual([2, BASE['old.html']]);
  });

  it.each<[string, () => void]>([
    ['the project was taken out', () => c.db.run("UPDATE machine_projects SET state = 'out'")],
    ['another folder is in it', () => c.db.run("UPDATE machine_projects SET folder_path = '/blog'")],
    ['the file is not in the base', () => c.db.run('DELETE FROM machine_project_files')],
    ['another version is in the base', () => c.db.run("UPDATE machine_project_files SET digest = 'other'")],
    ['it stayed out meanwhile', () => c.db.run("UPDATE machine_project_files SET why = 'too_big', digest = NULL")],
    ['the versions are not known', () => c.db.run('UPDATE changed_files SET base_digest = NULL, inside_digest = NULL')],
    ['only one of them is known', () => {
      c.db.run('UPDATE changed_files SET base_digest = NULL');
      c.db.run("UPDATE machine_project_files SET why = 'too_big', digest = NULL");
    }],
    ['the text was never kept', () => c.db.run('UPDATE machine_project_versions SET at = NULL')],
  ])('leaves the base alone when %s', async (_, change) => {
    await bringAll({ 'price.js': 'tax=2\n' });
    change();
    const all = () => [
      c.db.all('SELECT * FROM machine_projects'), c.db.all('SELECT * FROM machine_project_files'), c.db.all('SELECT * FROM machine_project_versions'),
    ];
    const before = all();
    const id = await apply();
    expect(folder()['price.js']).toBe('tax=2\n');
    expect(all()).toEqual(before);
    if (_ !== 'the text was never kept') {
      await c.service.undo(id);
      // A version that is not in there now can be there again later. That the owner does not want it counts all the same.
      const [project, files, versions] = before;
      const isOfAnother = ['the project was taken out', 'another folder is in it'].includes(_);
      expect(all()).toEqual([project, files, versions!.map((version) => ({ ...(version as object), ...(isOfAnother ? {} : { fate: 'no' }) }))]);
    }
  });

  it('to undo leaves the base alone when it has moved on, or when the old version is not kept any more', async () => {
    await bringAll({ 'price.js': 'tax=2\n' });
    const id = await apply();
    c.db.run('DELETE FROM machine_project_files WHERE to_nr IS NOT NULL');
    await c.service.undo(id);
    expect([folder()['price.js'], number(), base()['price.js'], fates()]).toEqual(['tax=1\n', 2, sha('tax=2\n'), { 'price.js': 'no' }]);
  });

  it('is written down together with the files, or not at all', async () => {
    await bringAll({ 'price.js': 'tax=2\n' });
    const set = openSet(c, thread);
    const files = good(c, set);
    c.db.exec("CREATE TRIGGER full BEFORE INSERT ON machine_project_files BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'CHANGES_CLOSED' });
    expect([folder(), number(), base(), openSet(c, thread).id]).toEqual([FILES, 1, BASE, set.id]);
  });

  it('counts there as well when it is undone on the Mac while the app is closed', async () => {
    await bringAll({ 'price.js': 'tax=2\n', 'new.js': 'n\n' });
    await apply();
    const set = c.service.listApplied()[0]!.number;
    c.db.close();
    expect(await script(c.root, ['undo', String(set)])).toMatchObject({ ok: true });
    c = openChanges(c.root);
    expect(folder()).toEqual(FILES);
    expect([number(), base(), fates()]).toEqual([3, BASE, { 'new.js': 'no', 'price.js': 'no' }]);
  });
});

describe('what goes in with the project', () => {
  const copied = (files: Record<string, unknown> = folder()) => ({ files: new Map(Object.keys(files).map((name) => [name, { mode: 0o644 }])), notCopied: [] });
  const waiting = (o = copied()) => c.service.waiting({ threadId: thread, project: shop, copied: o });

  it('is what waits on the card and fits, on top of the files of now', async () => {
    expect(await waiting()).toEqual([]);
    await runWith(c, thread, shop, {
      'src/cart.js': { old: 'two', text: '2' }, 'price.js': { old: 'tax=1', text: 'tax=2' }, 'old.html': null, 'mine.txt': { old: 'my own', text: 'ours' }, 'new.js': 'n\n',
    });
    const set = openSet(c, thread);
    c.service.look(set.id, { path: 'old.html', digest: fileOf(set, 'old.html').digest, keep: false });
    const mine = FILES['src/cart.js'].replace('six', '6');
    writeFiles(shop.path, { 'src/cart.js': mine, 'price.js': 'tax=3\n' });
    // One of the files could not be opened while the folder was copied.
    const { 'mine.txt': _, ...others } = folder();
    expect(await waiting(copied(others))).toEqual([
      { path: 'new.js', before: null, after: 'n\n' },
      { path: 'src/cart.js', before: mine, after: mine.replace('two', '2') },
    ]);
    expect(fileOf(openSet(c, thread), 'price.js')).toMatchObject({ state: 'clash', problem: 'same_lines' });
  });

  it('is not what waits for another folder', async () => {
    const blog = addProject(c, 'blog', { 'x.md': 'x\n' });
    await runWith(c, thread, blog, { 'x.md': { old: 'x', text: 'y' }, 'new.md': 'n\n' });
    expect(await waiting()).toEqual([]);
    expect(openSet(c, thread).files).toHaveLength(2);
  });

  it('is written down as there, and nothing else is', async () => {
    await runWith(c, thread, shop, { 'price.js': { old: 'tax=1', text: 'tax=2' }, 'old.html': null, 'new.js': 'n\n' });
    c.service.areInside(thread, [{ path: 'price.js', baseDigest: 'a', insideDigest: 'b' }, { path: 'old.html', baseDigest: 'c', insideDigest: '' }, { path: 'none', baseDigest: 'd', insideDigest: 'e' }]);
    expect(digests()).toEqual({ 'new.js': [null, null], 'old.html': ['c', ''], 'price.js': ['a', 'b'] });
    const before = rows();
    expect(() => c.db.transaction(() => {
      c.service.areInside(thread, [{ path: 'new.js', baseDigest: '', insideDigest: 'n' }]);
      throw new Error('It was not put in.');
    })).toThrow('It was not put in.');
    expect(rows()).toEqual(before);
    c.service.areInside(thread, []);
    expect(digests()).toEqual({ 'new.js': [null, null], 'old.html': [null, null], 'price.js': [null, null] });
    c.service.areInside(c.repo.createThread().id, []);
  });
});

describe('the folder on the Mac', () => {
  const whileRead = <T>(what: Parameters<typeof c.service.whileRead<T>>[1], o: { threadId?: string; project?: ProjectRecord; signal?: AbortSignal } = {}) =>
    c.service.whileRead({ threadId: thread, project: shop, signal: never, ...o }, what);
  const problem = async (o?: Parameters<typeof whileRead>[1]) => whileRead(async (one) => one, o);

  it('says why no copy may be made of it, and last of all that it is closed', async () => {
    expect(await problem()).toBeNull();
    c.repo.setProjectChanges(shop.id, false);
    expect(await problem()).toBe('folder_closed');
    const blog = addProject(c, 'blog', { 'x.md': 'x\n' });
    const other = c.repo.createThread().id;
    await runWith(c, other, blog, { 'x.md': { old: 'x', text: 'y' } });
    expect(await problem({ threadId: other })).toBe('failed');
    expect(await problem({ project: { ...shop, path: blog.path } })).toBe('folder_missing');
    expect(await problem({ project: { ...shop, id: 'none' } })).toBe('folder_missing');
    fs.renameSync(shop.path, `${shop.path}-away`);
    expect(await problem()).toBe('folder_missing');
    fs.symlinkSync(`${shop.path}-away`, shop.path);
    expect(await problem()).toBe('folder_missing');
  });

  it('is put right first when files are half written there, and says when that is not possible', async () => {
    await runWith(c, thread, shop, { 'price.js': { old: 'tax=1', text: 'tax=2' } });
    c.db.run("UPDATE change_sets SET status = 'applying'");
    writeFiles(shop.path, { 'price.js': 'tax=2\n' });
    expect(await whileRead(async (one) => [one, folder()['price.js']])).toEqual([null, 'tax=1\n']);
    c.db.run("UPDATE change_sets SET status = 'applying'");
    vi.spyOn(c.db, 'durably').mockImplementation(() => { throw new Error('database or disk is full'); });
    expect(await problem()).toBe('stuck');
    expect(await bringAll({ 'src/cart.js': CART })).toEqual({ ...nothing, problem: 'failed' });
  });

  it('is not written while it is read, and what comes back in the same turn does not wait for itself', async () => {
    await bringAll({ 'price.js': 'tax=2\n' });
    const set = openSet(c, thread);
    const files = good(c, set);
    const log: string[] = [];
    let applied!: Promise<unknown>;
    await whileRead(async () => {
      applied = c.service.apply(set.id, files).then(() => log.push('applied'));
      expect(await bringAll({ 'price.js': 'tax=2\n', 'new.js': 'n\n' })).toMatchObject({ changed: ['new.js'] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(folder()['price.js']).toBe('tax=1\n');
      log.push('read');
    });
    await applied;
    expect([log, folder()['price.js']]).toEqual([['read', 'applied'], 'tax=2\n']);
  });

  it('is left when it is stopped while it waits', async () => {
    let end!: () => void;
    const first = whileRead(() => new Promise<void>((resolve) => (end = resolve)));
    const stop = new AbortController();
    const second = vi.fn(async () => {});
    const waits = whileRead(second, { signal: stop.signal });
    stop.abort(new Error('Stopped.'));
    await expect(waits).rejects.toThrow('Stopped.');
    end();
    await first;
    expect(second).not.toHaveBeenCalled();
    await expect(whileRead(async () => { throw new Error('The line is gone.'); })).rejects.toThrow('The line is gone.');
    expect(await problem()).toBeNull();
  });

  it('is not written while an answer works in the workspace', async () => {
    await bringAll({ 'price.js': 'tax=2\n' });
    const set = openSet(c, thread);
    const files = good(c, set);
    const before = c.events.length;
    const [one, two] = [c.service.hold(thread), c.service.hold(thread)];
    expect(c.events.length).toBeGreaterThan(before);
    expect(openSet(c, thread).blocked).toBe('working');
    expect(c.events.at(-1)).toMatchObject({ type: 'changes.updated' });
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'RUN_CONFLICT' });
    one();
    one();
    expect(await refusal(c.service.apply(set.id, files))).toEqual({ code: 'RUN_CONFLICT' });
    const told = c.events.length;
    two();
    expect(c.events.length).toBe(told + 1);
    expect(openSet(c, thread).blocked).toBeNull();
    const [applied] = await c.service.apply(set.id, files);
    const again = c.service.hold(thread);
    expect(await refusal(c.service.undo(applied!.id))).toEqual({ code: 'RUN_CONFLICT' });
    again();
    await c.service.undo(applied!.id);
    expect(folder()).toEqual(FILES);
  });

  it('gives a copy to a run as before, also after a card from a workspace', async () => {
    await bringAll({ 'price.js': 'tax=2\n' });
    const run = await openRun(c, thread, shop);
    expect(readFiles(run.dir!)).toEqual({ ...FILES, 'price.js': 'tax=2\n' });
    await run.close();
    expect(digests()).toEqual({ 'price.js': [sha('tax=1\n'), sha('tax=2\n')] });
  });
});
