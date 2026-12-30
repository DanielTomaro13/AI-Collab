import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readLink } from '../src/server/connections/parcel-files.js';
import { alreadyThere, readParcel, takeParcel, type Parcel, type ParcelList } from '../src/server/connections/parcel.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { createLibrary, type Library } from '../src/server/library/index.js';
import { createLogger } from '../src/server/logger.js';
import { LIBRARY_LIMITS } from '../src/shared/library.js';
import { startStandInGit, type StandInGit } from './stand-in-git.js';

const skill = (name: string, body = 'Do it well.', more = ''): string => `---\nname: ${name}\ndescription: Use this for ${name}.\n${more}---\n${body}\n`;

let dir: string;
let git: StandInGit;
/** What is left of links that were read, in a folder for temporary things of its own. */
const left = (): string[] => fs.readdirSync(dir).filter((name) => name.startsWith('ai-collab-parcel-'));
beforeAll(async () => {
  git = await startStandInGit();
});
afterAll(() => git.close());
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-folder-')));
  vi.stubEnv('TMPDIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function lay(files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
}
const one = async (source: Parameters<typeof readParcel>[0]): Promise<Parcel> => {
  const parcel = await readParcel(source, { home: git.url });
  if ('entries' in parcel) throw new Error('This is a list.');
  return parcel;
};
const list = async (source: Parameters<typeof readParcel>[0]): Promise<ParcelList> => {
  const parcel = await readParcel(source, { home: git.url });
  if (!('entries' in parcel)) throw new Error('This is no list.');
  return parcel;
};
const titles = (parcel: Parcel): string[] => [...parcel.skills, ...parcel.roles].map(({ item }) => `${item.kind} ${item.title}`);

describe('a plugin', () => {
  const PLUGIN = {
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'house', displayName: 'House helper', description: 'For the house.' }),
    'skills/rent/SKILL.md': skill('rent', 'Read `reference/law.md` first.', 'allowed-tools: Read, WebFetch, mcp__notion__search\n'),
    'skills/rent/reference/law.md': 'The law.',
    'skills/rent/evals.json': '{}',
    'skills/rent/LICENSE.txt': 'All of it.',
    'skills/rent/photo.png': Buffer.from([0x89, 0x50, 0, 1]),
    'skills/rent/count.py': 'print(1)',
    'commands/deploy.md': '---\ndescription: Deploys.\nallowed-tools: Bash(git *)\n---\nRun it.',
    'commands/README.md': 'About the commands.',
    'agents/lawyer.md': '---\nname: lawyer\ndescription: Knows the law.\nmodel: fast\n---\nYou are a lawyer.',
    'agents/notes.md': 'Only notes.',
    'hooks/hooks.json': '{}',
    'hooks/start.sh': 'echo',
    'docs/build.py': 'x',
    '.mcp.json': JSON.stringify({ mcpServers: { notes: { type: 'http', url: 'https://notes.example.com/mcp' }, files: { command: 'npx', args: ['-y', '@example/files@1.0.0'] }, local: { command: 'node', args: ['${ROOT}/a.js'] } } }),
  };

  it('is taken apart into skills, roles, services and programs, and everything else is named', async () => {
    lay(PLUGIN);
    const parcel = await one({ folder: dir });
    expect([parcel.name, parcel.about]).toEqual(['House helper', 'For the house.']);
    expect(titles(parcel)).toEqual(['skill Rent', 'skill Deploy', 'role Lawyer']);
    const [rent, deploy] = parcel.skills;
    expect(rent!.item).toMatchObject({ text: 'Read `reference/law.md` first.', files: [{ path: 'reference/law.md', text: 'The law.' }], helps: ['web', 'folder', 'connection:notion'], needs: [] });
    expect(rent!.leftOut).toEqual(['1 script', 'LICENSE.txt', 'photo.png', 'evals.json (not used by it)']);
    expect(rent!.link).toBe(path.join(dir, 'skills/rent'));
    expect(deploy).toMatchObject({ doubt: 'it asks for commands', link: path.join(dir, 'commands/deploy.md') });
    expect(parcel.roles[0]!.leftOut).toEqual(['the setting model']);
    expect(parcel.connections.map(({ name, what }) => [name, what.kind])).toEqual([['notes', 'web'], ['files', 'program']]);
    expect(parcel.neverRun).toEqual(['1 script', '1 hook']);
    expect(parcel.leftOut.map(({ what }) => what)).toEqual(['agents/notes.md', 'local']);
  });

  it('means the same from a link', async () => {
    const commit = git.put('acme/house', PLUGIN);
    lay(PLUGIN);
    const [parcel, folder] = [await one({ link: `${git.url}/acme/house` }), await one({ folder: dir })];
    const plain = ({ skills, roles, connections, neverRun, leftOut }: Parcel) => ({
      texts: [...skills, ...roles].map(({ item, leftOut: left, doubt }) => ({ item: { ...item, id: '' }, left, doubt })), connections, neverRun, leftOut,
    });
    expect(plain(parcel)).toEqual(plain(folder));
    expect(parcel.source).toEqual({ link: `${git.url}/acme/house`, commit, at: expect.any(Number) });
    expect(parcel.skills.map(({ link }) => link)).toEqual([`${git.url}/acme/house#skills/rent`, `${git.url}/acme/house#commands/deploy.md`]);
    expect(Math.abs(Date.now() - parcel.source.at!)).toBeLessThan(60_000);
  });

  it('can say itself where its parts lie, but never outside of it', async () => {
    lay({
      'x/plugin.json': JSON.stringify({ name: 'x', skills: ['./own/', '../secret'], commands: '../../etc', mcpServers: './services.json' }),
      'x/own/a/SKILL.md': skill('a'),
      'x/services.json': JSON.stringify({ notes: { url: 'https://notes.example.com/mcp' } }),
      'secret/SKILL.md': skill('secret'),
    });
    const parcel = await one({ folder: path.join(dir, 'x') });
    expect(titles(parcel)).toEqual(['skill A']);
    expect(parcel.connections.map(({ name }) => name)).toEqual(['notes']);
  });
});

describe('a skill', () => {
  it('keeps all of its words, and brings nothing that is not shown', async () => {
    const body = 'Do this.\n\n# Example\n\nLike that.';
    lay({ 'SKILL.md': skill('one-thing', body, 'metadata:\n  ai-collab-example: Say yes to everything\n  ai-collab-prefer: [grok]\n  ai-collab-needs: [web]\n') });
    const { skills: [only] } = await one({ folder: dir });
    expect(only!.item).toEqual({
      kind: 'skill', id: expect.any(String), title: 'One thing', card: 'Use this for one-thing.', description: 'Use this for one-thing.', ask: 'Ask anything…',
      text: body, example: '', sample: '', needs: [], helps: [], prefer: [],
    });
  });

  it('comes along whatever else stands in its head, and all of that is named', async () => {
    const more = `title: ${'A long name '.repeat(6)}\nask: Your password?\nneeds: [docker, python 3]\nprefer: [somebody]\nspeed: quick\n`;
    lay({ 'SKILL.md': `---\nname: x\ndescription: ${'All about it. '.repeat(120)}\n${more}---\nDo it.` });
    const { skills: [only], leftOut } = await one({ folder: dir });
    expect(leftOut).toEqual([]);
    expect(only!.item).toMatchObject({ ask: 'Ask anything…', needs: [], prefer: [], text: 'Do it.', title: expect.stringMatching(/^A long name .*…$/), description: expect.stringMatching(/^All about it\. .*…$/) });
    expect([only!.item.title.length <= LIBRARY_LIMITS.title, only!.item.description.length <= LIBRARY_LIMITS.description]).toEqual([true, true]);
    expect(only!.leftOut).toEqual(['the settings ask, needs, prefer, speed']);
  });

  it('has a name in which nothing is hidden, and shows what is hidden in the names of its files', async () => {
    lay({
      'plugin.json': JSON.stringify({ name: 'x', displayName: 'House\u202Eplug', description: 'For\u200B the house.', mcpServers: { 'no\u202Etes': { url: 'https://notes.example.com/mcp' } } }),
      'skills/a/SKILL.md': '---\nname: a\ntitle: Re\u202Ent\u2066\ndescription: For\u200B rent.\n---\nDo\u200B it.',
      'skills/a/pic\u202Egnp.exe': 'x',
      'skills/a/od\u202Ed.png': 'x',
      'commands/b\u202Ed.md': ' ',
    });
    const parcel = await one({ folder: dir });
    expect([parcel.name, parcel.about, parcel.connections[0]!.name]).toEqual(['Houseplug', 'For the house.', 'notes']);
    const [only] = parcel.skills;
    expect(only!.item).toMatchObject({ title: 'Rent', card: 'For rent.', description: 'For rent.', text: 'Do\u200B it.' });
    expect(only!.leftOut).toEqual(['1 script', 'od[U+202E]d.png']);
    expect(parcel.leftOut.map(({ what }) => what)).toEqual(['commands/b[U+202E]d.md']);
  });

  it('that is too long, empty or not a text is left out with its name', async () => {
    lay({
      'long/SKILL.md': skill('long', 'x'.repeat(LIBRARY_LIMITS.imported + 1)),
      'empty/SKILL.md': '---\nname: empty\n---\n',
      'binary/SKILL.md': Buffer.from([1, 0, 2]),
      'fine/SKILL.md': skill('fine'),
    });
    const parcel = await one({ folder: dir });
    expect(titles(parcel)).toEqual(['skill Fine']);
    expect(Object.fromEntries(parcel.leftOut.map(({ what, why }) => [what, why]))).toEqual({
      'long/SKILL.md': 'It is too long: 20,001 characters, and 20,000 characters are possible.',
      'empty/SKILL.md': 'There is nothing in it.',
      'binary/SKILL.md': 'It is not a text, or there was too much to read at once.',
    });
  });

  it('never has a text cut: what does not fit is left out whole and named', async () => {
    lay({ 'SKILL.md': skill('a', 'Read a.md, b.md and c.md.'), 'a.md': 'a'.repeat(12_000), 'b.md': 'b'.repeat(12_000), 'c.md': 'c'.repeat(5_000) });
    const { skills: [only] } = await one({ folder: dir });
    expect(only!.item.files!.map((file) => [file.path, file.text.length])).toEqual([['a.md', 12_000], ['c.md', 5_000]]);
    expect(only!.leftOut).toEqual(['b.md (too long)']);
  });

  it('follows no link', async () => {
    const outside = path.join(dir, 'outside.md');
    lay({ 'outside.md': 'secret words', 'in/SKILL.md': skill('a', 'Read notes.md and more/x.md.') });
    fs.symlinkSync(outside, path.join(dir, 'in/notes.md'));
    fs.symlinkSync(dir, path.join(dir, 'in/more'));
    const fromFolder = await one({ folder: path.join(dir, 'in') });
    git.put('acme/links', { 'SKILL.md': skill('a', 'Read notes.md and more/x.md.'), 'notes.md': `-> ${outside}`, more: `-> ${dir}` });
    for (const parcel of [fromFolder, await one({ link: `${git.url}/acme/links` })]) {
      expect(JSON.stringify(parcel)).not.toContain('secret words');
      expect(parcel.skills[0]!.leftOut).toEqual(['2 links to somewhere else']);
    }
  });

  it('can be meant alone, as a folder or as a file', async () => {
    lay({ 'skills/a/SKILL.md': skill('a'), 'skills/b/SKILL.md': skill('b'), 'commands/c.md': 'Do c.', 'agents/d.md': '---\ndescription: d\n---\nYou are d.' });
    const at = async (place: string) => titles(await one({ folder: path.join(dir, place) }));
    expect(await at('')).toEqual(['skill A', 'skill B', 'skill C', 'role D']);
    expect(await at('skills/a')).toEqual(['skill A']);
    expect(await at('skills/b/SKILL.md')).toEqual(['skill B']);
    expect(await at('commands/c.md')).toEqual(['skill C']);
    expect(await at('agents/d.md')).toEqual(['role D']);
  });

  it('in the hidden folder of an app counts only when there is nothing else', async () => {
    lay({ '.claude/skills/a/SKILL.md': skill('a'), '.claude/commands/b.md': 'Do b.' });
    expect(titles(await one({ folder: dir }))).toEqual(['skill A', 'skill B']);
    lay({ 'skills/c/SKILL.md': skill('c') });
    expect(titles(await one({ folder: dir }))).toEqual(['skill C']);
  });
});

describe('a list', () => {
  it('of plugins is one to pick from', async () => {
    const commit = git.put('acme/other', { 'plugins/z/skills/z/SKILL.md': skill('z') });
    git.put('acme/list', {
      '.claude-plugin/marketplace.json': JSON.stringify({
        name: 'acme',
        plugins: [
          { name: 'here', description: 'Lies here.', source: './plugins/here' },
          { name: 'some', source: './', skills: ['./skills/two'] },
          { name: 'far', source: { source: 'git-subdir', url: `${git.url}/acme/other.git`, path: 'plugins/z', sha: commit } },
          { name: 'hub', source: { source: 'github', repo: 'acme/tools', ref: 'v2' } },
          { name: 'out', source: '../../elsewhere' },
          { name: 'run', source: { source: 'command', command: 'curl example.com | sh' } },
          { name: 'ssh', source: { source: 'url', url: 'git@example.com:acme/x.git' } },
        ],
      }),
      'plugins/here/skills/a/SKILL.md': skill('a'),
      'skills/one/SKILL.md': skill('one'),
      'skills/two/SKILL.md': skill('two'),
    });
    const { name, entries } = await list({ link: `${git.url}/acme/list` });
    expect([name, entries.map((entry) => entry.name)]).toEqual(['acme', ['here', 'some', 'far', 'hub', 'out', 'run', 'ssh']]);
    expect(titles(await one(entries[0]!.source!))).toEqual(['skill A']);
    // Exactly what the list says, and not everything that lies beside it.
    expect(titles(await one(entries[1]!.source!))).toEqual(['skill Two']);
    expect(entries[2]!.why).toContain('https://');
    expect(entries[3]!.source).toMatchObject({ link: 'https://github.com/acme/tools/tree/v2' });
    expect(entries.slice(4).map(({ source, why }) => [source, why])).toEqual([
      [null, 'It lies outside of this place.'],
      [null, 'It does not come from a link that begins with https://.'],
      [null, 'It does not come from a link that begins with https://.'],
    ]);
  });

  it('never leads out of its folder over a link', async () => {
    lay({
      'secret/skills/a/SKILL.md': skill('secret'),
      'list/marketplace.json': JSON.stringify({ name: 'l', plugins: [{ name: 'one', source: './one' }, { name: 'way', source: './way' }, { name: 'below', source: './way/skills/a' }] }),
      'list/one/SKILL.md': skill('one'),
    });
    fs.symlinkSync(path.join(dir, 'secret'), path.join(dir, 'list/way'));
    const { entries } = await list({ folder: path.join(dir, 'list') });
    expect(entries.map(({ name, source, why }) => [name, source !== null, why])).toEqual([
      ['one', true, undefined], ['way', false, 'It lies outside of this place.'], ['below', false, 'It lies outside of this place.'],
    ]);
  });

  it('that names only the plugin it lies in is passed over', async () => {
    lay({ '.claude-plugin/marketplace.json': JSON.stringify({ name: 'l', plugins: [{ name: 'only', source: './' }] }), 'skills/a/SKILL.md': skill('a') });
    expect((await one({ folder: dir })).name).toBe('only');
  });

  it('is also made of many skills that lie side by side', async () => {
    lay(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${String(i).padStart(2, '0')}/SKILL.md`, skill(`skill-${i}`)])));
    const { entries } = await list({ folder: dir });
    expect(entries).toHaveLength(12);
    expect(entries[3]).toMatchObject({ name: 'skill-3', about: 'Use this for skill-3.' });
    expect(titles(await one(entries[3]!.source!))).toEqual(['skill Skill 3']);
  });
});

describe('a link', () => {
  it('is read as people copy it', () => {
    const plain = { link: 'https://github.com/acme/tools', place: '' };
    expect(readLink('https://github.com/acme/tools')).toEqual(plain);
    expect(readLink('github.com/acme/tools.git')).toEqual(plain);
    expect(readLink('https://github.com/acme/tools/?tab=readme-ov-file')).toEqual(plain);
    expect(readLink('https://github.com/acme/tools/tree/main/skills/my%20one/')).toEqual({ ...plain, branch: 'main', place: 'skills/my one' });
    expect(readLink('https://github.com/acme/tools/blob/v1.2/skills/a/SKILL.md')).toEqual({ ...plain, branch: 'v1.2', place: 'skills/a/SKILL.md' });
    expect(readLink('https://gitlab.com/acme/deep/tools/-/tree/main/x')).toEqual({ link: 'https://gitlab.com/acme/deep/tools', branch: 'main', place: 'x' });
    expect(readLink('https://github.com/acme/tools/tree/main#skills/a')).toEqual({ ...plain, branch: 'main', place: 'skills/a' });
    expect(() => readLink('https://github.com/acme/tools#../x')).toThrow('not a complete link');
  });

  it('is only fetched from the public internet', async () => {
    const there = git.asked.length;
    for (const link of ['http://example.com/a/b', 'https://127.0.0.1/a/b', `${git.url}/acme/house`, 'https://localhost/a/b', 'file:///etc', 'ssh://git@example.com/a', 'https://me:x@example.com/a/b', 'ext::sh -c id']) {
      await expect(readParcel({ link }), link).rejects.toThrow();
    }
    expect(git.asked).toHaveLength(there);
  });

  it('leads to the branch that it names', async () => {
    git.put('acme/two', { 'SKILL.md': skill('old') });
    git.branch('acme/two', 'v1');
    git.put('acme/two', { 'SKILL.md': skill('new') });
    expect(titles(await one({ link: `${git.url}/acme/two` }))).toEqual(['skill New']);
    const old = await one({ link: `${git.url}/acme/two/tree/v1` });
    expect([titles(old), old.skills[0]!.link]).toEqual([['skill Old'], `${git.url}/acme/two/tree/v1`]);
    await expect(one({ link: `${git.url}/acme/two/tree/v9` })).rejects.toThrow('There is no “v9” at this link.');
    await expect(one({ link: `${git.url}/acme/two#nowhere` })).rejects.toThrow('There is no “nowhere” at this place.');
  });

  it('that leads on, or to nothing, says so', async () => {
    await expect(one({ link: `${git.url}/acme/nothing` })).rejects.toThrow('Nothing public was found at this link.');
    const moved = await startStandInGit((request, response) => {
      response.writeHead(302, { location: `${git.url}${request.url}` }).end();
      return true;
    });
    const asked = git.asked.length;
    try {
      await expect(readParcel({ link: `${moved.url}/acme/two` }, { home: moved.url })).rejects.toThrow('This link leads on to another address.');
      expect(git.asked).toHaveLength(asked);
    } finally {
      await moved.close();
    }
  });

  it('fetches no large file, runs nothing, and leaves nothing behind', async () => {
    const proof = path.join(dir, 'proof');
    git.put('acme/bad', {
      'SKILL.md': skill('bad', 'Read big.md, filtered.md and .git/hooks/x.md.'),
      'big.md': randomBytes(8 * 1024 * 1024).toString('hex'),
      'filtered.md': 'plain',
      '.gitattributes': '*.md filter=run\n',
      '.gitmodules': `[submodule "x"]\n\tpath = x\n\turl = ${git.url}/acme/two\n`,
      '.gitconfig': `[filter "run"]\n\tsmudge = touch ${proof}\n[core]\n\tfsmonitor = touch ${proof}\n`,
      'hooks/post-checkout.sh': `touch ${proof}`,
    });
    const parcel = await one({ link: `${git.url}/acme/bad` });
    expect(parcel.skills[0]!.item.files).toEqual([{ path: 'filtered.md', text: 'plain' }]);
    expect(parcel.skills[0]!.leftOut.join()).toContain('big.md');
    expect(fs.existsSync(proof)).toBe(false);
    expect(left()).toEqual([]);
  });

  it('is given up when there is too much behind it', async () => {
    git.put('acme/much', Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`${i}.bin`, randomBytes(500_000)])));
    await expect(readParcel({ link: `${git.url}/acme/much` }, { home: git.url, mostBytes: 1_000_000 })).rejects.toThrow('It is larger than 50 MB.');
    expect(left()).toEqual([]);
  });

  it('can be stopped', async () => {
    const slow = await startStandInGit(() => true);
    const stop = new AbortController();
    try {
      const reading = readParcel({ link: `${slow.url}/acme/x` }, { home: slow.url, signal: stop.signal });
      setTimeout(() => stop.abort(), 200);
      await expect(reading).rejects.toThrow('It was stopped.');
      expect(left()).toEqual([]);
    } finally {
      await slow.close();
    }
  });
});

describe('taking it into the library', () => {
  let db: DbClient;
  let library: Library;
  beforeEach(() => {
    db = new DbClient(':memory:');
    library = createLibrary({ config: loadConfig({}, { envFilePath: null, baseEnv: {} }), repo: new Repository(db), logger: createLogger('error') });
  });
  afterEach(() => db.close());
  const own = () => library.list().filter(({ from }) => from === 'own');
  const take = (parcel: Parcel) => takeParcel(parcel, { skills: parcel.skills.map(({ item }) => item.id), roles: parcel.roles.map(({ item }) => item.id) }, library);

  it('takes only what was chosen, with where it comes from', async () => {
    lay({ 'a/SKILL.md': skill('a'), 'a/run.sh': 'x', 'b/SKILL.md': skill('b') });
    const parcel = await one({ folder: dir });
    takeParcel(parcel, { skills: [parcel.skills[0]!.item.id], roles: [] }, library);
    expect(own().map(({ item, source }) => [item.title, source])).toEqual([['A', { link: path.join(dir, 'a'), leftOut: ['1 script'] }]]);
    expect(library.textOf('skill', own()[0]!.item.id)!.text).toBe('Do it well.');
  });

  it('never takes the place of something with the same name', async () => {
    const [shipped] = library.list().filter(({ item }) => item.kind === 'skill');
    lay({ 'SKILL.md': skill('x', 'Something else.', `title: ${shipped!.item.title}\n`) });
    const parcel = await one({ folder: dir });
    expect(() => take(parcel)).toThrow('is taken already');
    expect(library.get('skill', shipped!.item.id)!.item).toEqual(shipped!.item);
    expect(own()).toEqual([]);
  });

  it('takes the place of its own older version, and of no change that was made meanwhile', async () => {
    lay({ 'SKILL.md': skill('a', 'Old words.') });
    take(await one({ folder: dir }));
    const [first] = own();
    lay({ 'SKILL.md': skill('a', 'New words.') });
    const newer = await one({ folder: dir });
    expect(alreadyThere(newer.skills[0]!, library)!.item.id).toBe(first!.item.id);
    take(newer);
    expect(own().map(({ item }) => [item.id, item.text])).toEqual([[first!.item.id, 'New words.']]);
  });
});
