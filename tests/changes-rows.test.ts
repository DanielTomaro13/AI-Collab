import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { knownNames } from '../src/server/changes/known-names.js';
import { marksOf, pathProblem } from '../src/server/changes/rules.js';
import { FileChanges } from '../src/server/changes/service.js';
import { ChangeStore } from '../src/server/changes/store.js';
import { digestOf } from '../src/server/changes/lines.js';
import { DbClient, DEFAULT_MIGRATIONS_DIR } from '../src/server/db/client.js';
import { Repository, type ProjectRecord } from '../src/server/db/repo.js';
import type { FileProblem, FileReason, Tried } from '../src/shared/changes.js';
import {
  addProject, configFor, fileOf, good, makeRoot, openChanges, openSet, readFiles, runWith, type Changes,
} from './changes-harness.js';

/** What is known about names and files, for changes from a copy and from a workspace. */

describe('names that are looked up', () => {
  /** The same numbers in every run. */
  function numbers(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (state >>> 8) % below;
    };
  }
  const PARTS = [
    'a', 'A', 'b', 'B', 'ab', 'aB', 'a.js', 'A.js', 'a.jsx', 'src', 'Src', 'src2', 'caf\u00e9', 'cafe\u0301', 'CAF\u00c9', 'cafe', '\ufb01x', 'fix', 'FIX', '\u212a', 'k', 'K',
    '\u0130', 'i\u0307', 'i', '@', '`', '[', '{', ' a', 'a ', 'a\u00a0b', '.x', '.gitignore', 'node_modules', 'build', '.env', 'x.pem', '\u{1f600}', '\u{1f601}', 'a-b', 'a_b', '1', '\u2100',
  ];
  const WHY: FileReason[] = ['link', 'too_big'];

  it('get the same answer as name by name, also when some were added', () => {
    const next = numbers(7);
    const name = (): string => Array.from({ length: 1 + next(4) }, () => PARTS[next(PARTS.length)]!).join('/');
    const answers = new Map<string, number>();
    let asked = 0;
    for (let round = 0; round < 400; round += 1) {
      const files = new Map(Array.from({ length: next(12) }, () => [name(), { mode: 0o644 }]));
      const notCopied: FileProblem[] = Array.from({ length: next(12) }, () => ({ path: name(), why: WHY[next(WHY.length)]! }));
      const known = knownNames({ files, notCopied });
      for (let i = 0; i < 25; i += 1) {
        const wanted = name();
        const why = pathProblem(wanted, { files, notCopied });
        expect(known.problemOf(wanted), JSON.stringify([wanted, [...files.keys()], notCopied])).toBe(why);
        answers.set(String(why), (answers.get(String(why)) ?? 0) + 1);
        asked += 1;
        if (why === null && next(3) === 0) {
          files.set(wanted, { mode: 0o644 });
          known.add(wanted);
        }
      }
    }
    expect(asked).toBe(10_000);
    // Each kind of answer came up many times.
    for (const why of ['null', 'same_name', 'not_a_file', 'link', 'bad_name', 'protected']) expect(answers.get(why), why).toBeGreaterThan(50);
  });

  it('are found at once, also 5,000 new ones beside 20,000', () => {
    const files = new Map(Array.from({ length: 20_000 }, (_, i) => [`packages/part-${i % 400}/src/file-${i}.ts`, { mode: 0o644 }]));
    const started = performance.now();
    const known = knownNames({ files, notCopied: [] });
    for (let i = 0; i < 5000; i += 1) {
      const name = `packages/part-${i % 400}/src/new-${i}.ts`;
      expect(known.problemOf(name)).toBeNull();
      known.add(name);
    }
    expect(performance.now() - started).toBeLessThan(1000);
    expect(known.problemOf('packages/part-3/src/NEW-403.ts')).toBe('same_name');
    expect(known.problemOf('packages/part-3/src/new-403.ts/x')).toBe('not_a_file');
  });
});

it('names that lie a long way down are found as fast as others', () => {
  const deep = Array.from({ length: 400 }, () => 'a').join('/');
  const known = knownNames({ files: new Map([['a.ts', { mode: 0o644 }]]), notCopied: [] });
  const started = performance.now();
  for (let i = 0; i < 2_000; i += 1) {
    expect(known.problemOf(`${deep}/new-${i}.ts`)).toBeNull();
    known.add(`${deep}/new-${i}.ts`);
  }
  // With a look at each whole path above them it takes many times as long.
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(known.problemOf(`${deep}/NEW-3.ts`)).toBe('same_name');
  expect(known.problemOf(deep)).toBe('not_a_file');
  expect(known.problemOf(`${deep.slice(0, -1)}A/x.ts`)).toBe('same_name');
});

describe('a lock file', () => {
  const isMarked = (name: string, before: string | null, after: string) =>
    marksOf({ path: name, before, after, mode: null }).includes('new_address');
  const npm = (...urls: string[]) =>
    JSON.stringify({ packages: Object.fromEntries(urls.map((url, i) => [`node_modules/p${i}`, { version: '1.0.0', resolved: url }])) }, null, 2);
  const HOME = 'https://registry.npmjs.org/a/-/a-1.0.0.tgz';

  it('is marked when it names a server that was not in it before', () => {
    const more = `${HOME.replace('a-1', 'b-2')}`;
    expect(isMarked('package-lock.json', npm(HOME), npm(HOME, more))).toBe(false);
    expect(isMarked('package-lock.json', npm(HOME), npm(HOME, 'https://files.example/b.tgz'))).toBe(true);
    expect(isMarked('web/package-lock.json', npm(HOME, 'https://files.example/b.tgz'), npm(HOME, 'https://FILES.example/c.tgz'))).toBe(false);
    expect(isMarked('package-lock.json', npm(HOME, 'https://files.example/b.tgz'), npm(HOME))).toBe(false);
    // A new one names all of them for the first time.
    expect(isMarked('package-lock.json', null, npm(HOME))).toBe(true);
    expect(isMarked('src/list.json', npm(HOME), npm('https://files.example/b.tgz'))).toBe(false);
  });

  it.each([
    ['another port', 'https://registry.npmjs.org:8443/a.tgz'],
    ['a name in front', 'https://registry.npmjs.org@files.example/a.tgz'],
    ['a name with odd signs in front', 'https://registry.npmjs.org, x\'y@files.example/a.tgz'],
    ['a very long name in front', `https://registry.npmjs.org${' '.repeat(500)}@files.example/a.tgz`],
    ['other slashes', 'https:\\\\files.example/a.tgz'],
    ['one slash', 'https:/files.example/a.tgz'],
    ['no slash', 'https:files.example/a.tgz'],
    ['a repository', 'git+ssh://git@files.example/a/b.git#1234567'],
    ['a repository in short', 'git@files.example:a/b.git'],
    ['a place in short', 'github:owner/name#1234567'],
    ['another kind of address', 'ftp://files.example/a.tgz'],
    ['a number', 'http://192.0.2.7/a.tgz'],
  ])('is marked for %s', (_, url) => {
    expect(isMarked('package-lock.json', npm(HOME), npm(HOME, url))).toBe(true);
  });

  it('is marked for an address whose signs are written in another way', () => {
    const written = (url: string) => npm(HOME, 'HERE').replace('HERE', url);
    expect(isMarked('package-lock.json', npm(HOME), written('https:\\/\\/files.example\\/a.tgz'))).toBe(true);
    expect(isMarked('package-lock.json', npm(HOME), written('\\u0068ttps:\\u002f\\u002ffiles.example/a.tgz'))).toBe(true);
    expect(isMarked('package-lock.json', npm(HOME), written('https://registry.npmjs.org\\u0009@files.example/a.tgz'))).toBe(true);
    expect(isMarked('package-lock.json', npm(HOME), written('https://registry.npmjs.org\\t@files.example/a.tgz'))).toBe(true);
    expect(isMarked('package-lock.json', npm(HOME), written('https://registry.npmjs.org\\u000a@files.example/a.tgz'))).toBe(true);
    expect(isMarked('package-lock.json', npm(HOME), written('https://registry.npmjs.org\\u0022@files.example/a.tgz'))).toBe(true);
    expect(isMarked('package-lock.json', npm(HOME), written('https:\\/\\/registry.npmjs.org\\/a.tgz'))).toBe(false);
  });

  it('is not marked for what is only there to read, or for names and versions', () => {
    const before = npm(HOME);
    const funding = { funding: { type: 'opencollective', url: 'https://collective.example/a' }, deprecated: 'See https://notes.example/a' };
    const after = JSON.stringify({ packages: { 'node_modules/p0': { version: '2.0.0', resolved: HOME, ...funding } } }, null, 2);
    expect(isMarked('package-lock.json', before, after)).toBe(false);
    const pnpm = "packages:\n\n  lodash@4.17.21:\n    resolution: {integrity: sha512-abc==}\n";
    expect(isMarked('pnpm-lock.yaml', pnpm, `${pnpm}\n  '@types/node@22.1.0':\n    resolution: {integrity: sha512-def==}\n`)).toBe(false);
    expect(isMarked('pnpm-lock.yaml', pnpm, `${pnpm}\n  a@1.0.0:\n    resolution: {tarball: https://files.example/a.tgz}\n`)).toBe(true);
    expect(isMarked('pnpm-lock.yaml', pnpm, `${pnpm}\n  a@1.0.0:\n    resolution: {tarball: 'https://files.example'}\n`)).toBe(true);
  });

  it('is marked in the forms of other tools', () => {
    const go = 'github.com/a/b v1.0.0 h1:abc=\ngithub.com/a/b v1.0.0/go.mod h1:def=\n';
    expect(isMarked('go.sum', go, `${go}github.com/c/d v1.2.0 h1:ghi=\n`)).toBe(false);
    expect(isMarked('go.sum', go, `${go}modules.example/d v1.2.0 h1:ghi=\n`)).toBe(true);
    const cargo = 'source = "registry+https://github.com/rust-lang/crates.io-index"\n';
    expect(isMarked('Cargo.lock', cargo, `${cargo}${cargo}`)).toBe(false);
    expect(isMarked('Cargo.lock', cargo, `${cargo}source = "git+https://code.example/x?branch=main#123"\n`)).toBe(true);
    const gem = 'GEM\n  remote: https://rubygems.org/\n';
    expect(isMarked('Gemfile.lock', gem, `GIT\n  remote: https://code.example\n${gem}`)).toBe(true);
    // Two in one line.
    expect(isMarked('yarn.lock', 'a https://one.example b\n', 'a https://one.example https://two.example b\n')).toBe(true);
  });

  it('is looked through quickly, whatever is in it', () => {
    const long = 1_900_000;
    const texts = ['a.', 'https:', 'https://', 'git@', 'git@a', '))', ' ', '\\u0', '"url":"', 'github:', 'a://'].map((part) => part.repeat(long / part.length));
    const started = performance.now();
    for (const text of texts) isMarked('package-lock.json', null, text);
    for (const text of texts) isMarked('go.sum', null, text);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

describe('a set', () => {
  const TRIED: Tried = { command: 'npm test', end: 'well', code: null, at: 5, isAfter: true, others: 0 };
  let c: Changes;
  let shop: ProjectRecord;
  let thread = '';
  beforeEach(() => {
    c = openChanges(makeRoot());
    shop = addProject(c, 'shop', { 'a.js': 'one\ntwo\n', 'b.js': 'b\n', 'c.js': 'c\n' });
    thread = c.repo.createThread().id;
  });
  afterEach(() => {
    c.db.close();
    fs.rmSync(c.root, { recursive: true, force: true });
  });
  const store = () => new ChangeStore(c.db);
  const digests = () => {
    const set = store().openSet(thread);
    return Object.fromEntries((set ? store().files(set.id) : []).map((file) => [file.path, [file.baseDigest, file.insideDigest]]));
  };
  /** As if these changes had come out of a workspace. */
  function fromWorkspace(): void {
    c.db.run('UPDATE change_sets SET workspace_json = ?', JSON.stringify({ tried: TRIED }));
    c.db.run("UPDATE changed_files SET base_digest = 'old ' || path, inside_digest = 'new ' || path");
  }

  it('says nothing about a workspace when it comes from a copy', async () => {
    await runWith(c, thread, shop, { 'a.js': { old: 'two', text: '2' } });
    const set = openSet(c, thread);
    expect(Object.keys(set)).toEqual([
      'id', 'number', 'runId', 'folder', 'status', 'blocked', 'canUndo', 'note', 'notCopied', 'files', 'createdAt', 'decidedAt',
    ]);
    expect(digests()).toEqual({ 'a.js': [null, null] });
    expect(JSON.stringify(set)).not.toContain('igest":null');
  });

  it('keeps what is known about the workspace while the owner looks, and when a part is applied', async () => {
    await runWith(c, thread, shop, { 'a.js': { old: 'two', text: '2' }, 'b.js': null, 'c.js': null });
    fromWorkspace();
    const first = openSet(c, thread);
    expect(first.workspace).toEqual({ tried: TRIED });
    const [a] = good(c, first, ['a.js']);
    c.service.look(first.id, { path: 'b.js', digest: fileOf(first, 'b.js').digest, keep: false });
    expect(digests()).toEqual({ 'a.js': ['old a.js', 'new a.js'], 'b.js': ['old b.js', 'new b.js'], 'c.js': ['old c.js', 'new c.js'] });
    const sets = await c.service.apply(first.id, [a!]);
    expect(sets.map((set) => [set.status, set.workspace])).toEqual([['applied', { tried: TRIED }], ['open', { tried: TRIED }]]);
    expect(digests()).toEqual({ 'b.js': ['old b.js', 'new b.js'], 'c.js': ['old c.js', 'new c.js'] });
  });

  it('no longer takes a file for that of the workspace when an agent goes on with it in a copy', async () => {
    await runWith(c, thread, shop, { 'a.js': { old: 'two', text: '2' }, 'b.js': null });
    fromWorkspace();
    await runWith(c, thread, shop, { 'a.js': { old: 'one', text: '1' } });
    expect(digests()).toEqual({ 'a.js': [null, null], 'b.js': ['old b.js', 'new b.js'] });
    // The test there ran without this change.
    expect(openSet(c, thread).workspace).toEqual({ tried: { ...TRIED, isAfter: false } });
  });

  it('says which lock file of a copy names a new server', async () => {
    const lock = (server: string) => `a@1:\n  resolved "https://${server}/a.tgz"\n`;
    fs.writeFileSync(path.join(shop.path, 'yarn.lock'), lock('one.example'));
    await runWith(c, thread, shop, { 'yarn.lock': { old: 'a@1:', text: 'a@2:' }, 'a.js': { old: 'two', text: '2' } });
    expect(fileOf(openSet(c, thread), 'yarn.lock').marks).toEqual([]);
    await runWith(c, thread, shop, { 'yarn.lock': { old: '  resolved "https://one.example/a.tgz"', text: '  resolved "https://two.example/a.tgz"' } });
    expect(openSet(c, thread).files.map((file) => [file.path, file.marks])).toEqual([['a.js', []], ['yarn.lock', ['new_address']]]);
  });

  it('is put right after an interruption also in the data of an older version of the app', async () => {
    const older = path.join(c.root, 'migrations');
    fs.mkdirSync(older);
    for (const name of fs.readdirSync(DEFAULT_MIGRATIONS_DIR).filter((one) => one < '019')) {
      fs.copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, name), path.join(older, name));
    }
    const db = new DbClient(path.join(c.root, 'older.db'), { migrationsDir: older });
    try {
      const repo = new Repository(db);
      repo.createProject({ name: 'shop', path: shop.path });
      const id = repo.createThread().id;
      db.run(
        "INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, created_at) VALUES ('s', ?, 'r', ?, 'shop', 'applying', 1)",
        id, shop.path,
      );
      db.run(
        `INSERT INTO changed_files (set_id, path, kind, before_text, after_text, mode, digest, added, removed)
         VALUES ('s', 'b.js', 'changed', 'b\n', 'B\n', 420, ?, 1, 1)`,
        digestOf('b.js', 'b\n', 'B\n'),
      );
      fs.writeFileSync(path.join(shop.path, 'b.js'), 'B\n');
      const service = new FileChanges({ config: configFor(c.root), repo, logger: { info: () => {}, warn: () => {} }, publish: () => {} });
      await service.recover();
      expect(readFiles(shop.path)['b.js']).toBe('b\n');
      expect(db.get('SELECT status, note_json AS note FROM change_sets')).toEqual({ status: 'open', note: '{"what":"put_back","files":[]}' });
    } finally {
      db.close();
    }
  });
});
