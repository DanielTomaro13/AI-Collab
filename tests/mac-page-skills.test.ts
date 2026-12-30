import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../src/server/db/repo.js';
import { createLibrary, type Library } from '../src/server/library/index.js';
import { createLogger } from '../src/server/logger.js';
import { openMac, type VisitedMac } from './mac-page-visitor.js';
import { startStandInGit, type StandInGit } from './stand-in-git.js';
import { startStandInService } from './stand-in-service.js';

let git: StandInGit;
let mac: VisitedMac;
let library: Library;
beforeAll(async () => {
  git = await startStandInGit();
});
afterAll(() => git.close());
beforeEach(async () => {
  mac = await openMac({ linksAt: git.url, home: '/nowhere' });
  // What the app itself sees, which reads the same data.
  library = createLibrary({ config: mac.config, repo: new Repository(mac.db), logger: createLogger('error') });
});
afterEach(() => mac.close());

const at = () => mac.visitor;
const own = () => library.list().filter(({ from }) => from === 'own');
const skill = (name: string, body = 'Do it well.', more = ''): string => `---\nname: ${name}\ndescription: Use this for ${name}.\n${more}---\n${body}\n`;
const link = (project: string): string => `${git.url}/acme/${project}`;
const put = (project: string, files: Record<string, string>): string => git.put(`acme/${project}`, files);
const host = () => new URL(git.url).host;

async function look(from: string): Promise<void> {
  await at().open(`${mac.page.url}skills`);
  await at().press('Look at it', { from });
}

describe('a skill from a link', () => {
  it('is read first, and then goes into the library exactly as it was shown', async () => {
    put('rent', { 'SKILL.md': skill('rent', 'Read law.md.\u200B', 'allowed-tools: Bash\n'), 'law.md': 'The law.', 'run.sh': 'x' });
    await at().press('Skills and plugins');
    await at().press('Look at it', { from: link('rent') });
    expect(at().title).toBe('Rent');
    expect(at().text).toContain(`Read this first. A skill tells your agents how to work. This one comes from ${host()}/acme/rent, as of`);
    expect(at().text).toContain('What your agents read Read law.md.[U+200B] law.md The law.');
    expect(at().text).toContain('There are signs in it that nobody can see.');
    expect(at().text).toContain('“Rent” may not work here: it asks for commands.');
    expect(at().text).toContain('Left out: 1 script.');
    expect(own()).toEqual([]);

    // What changes at its source after that is not taken.
    put('rent', { 'SKILL.md': skill('rent', 'Something else.') });
    await at().press('Put it into the library');
    expect(at().note).toBe('“Rent” is in the Library of the app now.');
    expect(own().map(({ item, source }) => [item.title, item.text, item.files, source!.link, source!.leftOut])).toEqual([
      ['Rent', 'Read law.md.\u200B', [{ path: 'law.md', text: 'The law.' }], link('rent'), ['1 script']],
    ]);
  });

  it('that has not changed says so, and a newer one shows what is different', async () => {
    put('newer', { 'SKILL.md': skill('newer', 'First.\nSecond.\nThird.') });
    await look(link('newer'));
    await at().press('Put it into the library');
    await at().press('Look for a newer one');
    expect(at().text).toContain('Already in your library. Nothing has changed.');
    expect(() => at().link('Put it')).toThrow();

    put('newer', { 'SKILL.md': skill('newer', 'First.\nZwei.\nThird.') });
    await look(link('newer'));
    expect(at().document.querySelector('del')!.textContent).toBe('Taken away: Second.');
    expect(at().document.querySelector('ins')!.textContent).toBe('New: Zwei.');
    expect(own()[0]!.item.text).toContain('Second.');
    const { id } = own()[0]!.item;
    await at().press('Put it into the library');
    expect(own().map((entry) => [entry.item.id, entry.item.text])).toEqual([[id, 'First.\nZwei.\nThird.']]);
  });

  it('needs another name when its own is taken, and keeps that when a newer one comes', async () => {
    const theirs = library.list().find(({ item }) => item.kind === 'skill')!;
    const file = (body: string) => ({ 'SKILL.md': skill('x', body, `title: ${theirs.item.title}\n`) });
    put('taken', file('Other words.'));
    await look(link('taken'));
    expect(at().text).toContain(`You have “${theirs.item.title}” already, so this one needs another name.`);
    const name = at().document.querySelector<HTMLInputElement>('input[type="text"]')!;
    await at().press('Put it into the library', { [name.name]: theirs.item.title });
    expect([at().status, at().note]).toEqual([422, `"${theirs.item.title}" is taken already. Choose another name.`]);
    await at().press('Put it into the library', { [name.name]: 'My own' });
    put('taken', file('Newer words.'));
    await look(link('taken'));
    await at().press('Put it into the library');
    expect(own().map(({ item }) => [item.title, item.text])).toEqual([['My own', 'Newer words.']]);
    expect(library.get('skill', theirs.item.id)!.item).toEqual(theirs.item);
  });

  it('with something like a key in it does not come in, and the page says which one', async () => {
    const key = ['sk', 'ant', 'api03', `abcdefghi${'j'.repeat(6)}1234567890`].join('-');
    put('keys', { 'a/SKILL.md': skill('a'), 'b/SKILL.md': skill('b', `Use ${key}.`) });
    await look(link('keys'));
    const [a, b] = [...at().document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(({ name }) => name);
    await at().press('Take what is ticked', { [a!]: true, [b!]: true });
    expect(at().note).toBe('There is something in “B” that looks like a key or a password. Such a text does not go into the library.');
    expect(own()).toEqual([]);
    expect(at().document.querySelector<HTMLInputElement>(`[name="${a}"]`)!.checked).toBe(true);
  });

  it('can be removed again', async () => {
    put('gone', { 'SKILL.md': skill('gone') });
    await look(link('gone'));
    await at().press('Put it into the library');
    await at().press('Remove');
    expect(at().title).toBe('Remove “Gone”?');
    await at().press('Remove');
    expect(at().note).toBe('“Gone” is removed.');
    expect(own()).toEqual([]);
  });

  it('says what is wrong with a link', async () => {
    await look(link('nothing'));
    expect(at().note).toContain('Nothing public was found at this link.');
    await look('git@example.com:acme/x.git');
    expect([at().status, at().note]).toEqual([422, 'This link needs a sign-in. Use the one that begins with https://.']);
    expect(at().document.querySelector<HTMLInputElement>('[name="from"]')!.value).toBe('git@example.com:acme/x.git');
    await look(path.join(mac.dir, 'nowhere'));
    expect(at().note).toContain('There is nothing at');
  });
});

describe('a plugin', () => {
  it('has a tick for each part, and its services are connected like any other', async () => {
    const service = await startStandInService();
    const dir = path.join(mac.dir, 'my plugin');
    const lay = (name: string, text: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    };
    lay('plugin.json', JSON.stringify({ name: 'House', mcpServers: { notes: { url: service.url }, box: { command: 'docker' } } }));
    lay('skills/a/SKILL.md', skill('a'));
    lay('skills/b/SKILL.md', skill('b'));
    lay('agents/c.md', '---\ndescription: Knows.\n---\nYou are c.');
    lay('hooks/hooks.json', '{}');
    try {
      await look(`"${dir}"`);
      expect(at().title).toBe('House');
      expect(at().text).toContain('Left out 1 hook. AI-Collab never runs these. box: It runs in Docker. AI-Collab starts only programs from npm.');
      const ticks = [...at().document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
      expect(ticks.map(({ checked }) => checked)).toEqual([false, false, false]);
      await at().press('Take what is ticked');
      expect(at().note).toBe('Tick what you want to have.');
      await at().press('Take what is ticked', { [ticks[1]!.name]: true, [ticks[2]!.name]: true });
      expect(at().note).toBe('2 texts are in the Library of the app now.');
      expect(own().map(({ item }) => `${item.kind} ${item.title}`).toSorted()).toEqual(['role C', 'skill B']);

      await at().press('Connect');
      expect(at().title).toBe('Another address');
      await at().press('Connect');
      expect(at().title).toBe('notes has 3 tools');
      expect(mac.store.list()[0]).toMatchObject({ name: 'notes', fromPlugin: 'House', isOn: false, agents: [] });
    } finally {
      await service.close();
    }
  });

  it('is picked from a list, which can be searched', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `part-${i}`);
    put('list', {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'Many', plugins: [...names.map((name) => ({ name, source: `./${name}` })), { name: 'far', source: 'x\\y' }] }),
      'part-7/skills/seven/SKILL.md': skill('seven'),
    });
    await look(link('list'));
    expect(at().title).toBe('Many');
    expect(at().text).toContain('far Not possible: It lies outside of this place.');
    // Only what can be opened has the arrow.
    expect([...at().document.querySelectorAll('.row')].filter((row) => row.querySelector('.go')).every(({ tagName }) => tagName === 'BUTTON')).toBe(true);
    expect(at().document.querySelectorAll('.row .go')).toHaveLength(names.length);
    await at().press('Search', { find: 'PART-7' });
    expect(at().document.querySelectorAll('button.row')).toHaveLength(1);
    await at().press('part-7');
    expect(at().title).toBe('part-7');
    expect(at().text).toContain('Use this for seven.');
  });
});
