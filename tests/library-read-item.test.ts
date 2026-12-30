import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LibraryKind } from '../src/shared/library.js';
import { readItem } from '../src/server/library/read-item.js';
import { readShipped } from '../src/server/library/shipped.js';

const read = (kind: LibraryKind, file: string, id = 'it') => readItem(kind, id, file).item;
const file = (head: string[], body = 'Do it well.') => ['---', 'name: it', ...head, '---', body].join('\n');
const refusal = (kind: LibraryKind, text: string) => {
  try {
    read(kind, text);
  } catch (err) {
    return (err as Error).message;
  }
  return null;
};

describe('a file of the library', () => {
  it('is read as a role, and what follows "# Example" is only shown', () => {
    const role = read(
      'role',
      file(
        ['title: Editor', 'description: Improves your text.', 'ask: Paste your text…', 'example: "Hi Tom"', 'helps: [folder, web]',
          'needs: [connection:notion]', 'prefer: [chatgpt, claude]', 'speed: deep', 'group: code', 'skills: [short, table]'],
        '\nImprove it.\n\n1. Keep the voice.\n\n# Example\nHi Tom, …\n\n# Example\nagain',
      ),
    );
    expect(role).toEqual({
      kind: 'role',
      id: 'it',
      title: 'Editor',
      card: 'Improves your text.',
      description: 'Improves your text.',
      ask: 'Paste your text…',
      example: 'Hi Tom',
      sample: 'Hi Tom, …\n\n# Example\nagain',
      needs: ['connection:notion'],
      helps: ['folder', 'web'],
      prefer: ['codex', 'claude'],
      speed: 'deep',
      group: 'code',
      text: 'Improve it.\n\n1. Keep the voice.',
      skills: ['short', 'table'],
    });
  });

  it('is read as a skill in the open form, whose words for this app stand below "metadata"', () => {
    const skill = read(
      'skill',
      file([
        'description: Plans a change. Use when something should be different.',
        'license: MIT',
        'metadata:',
        '  author: somebody',
        '  ai-collab-title: Plan a change',
        '  ai-collab-card: "What to decide, and small steps."',
        '  ai-collab-ask: What should be different?',
        '  ai-collab-example: A button.',
        '  ai-collab-helps: folder',
        '  ai-collab-group: code',
      ]),
    );
    expect(skill).toMatchObject({
      title: 'Plan a change',
      card: 'What to decide, and small steps.',
      description: 'Plans a change. Use when something should be different.',
      ask: 'What should be different?',
      example: 'A button.',
      helps: ['folder'],
      group: 'code',
      text: 'Do it well.',
    });
  });

  it('is read as a workflow with its steps, which name earlier ones by their titles', () => {
    const body = [
      '## Read', 'agents: 2', '', 'Read it.', '', 'All of it.', '## Think', 'agents: all', 'who: not Read', 'sees: Read', '', 'Think.',
      '## Check', 'who: chatgpt', 'role: critic', '', 'Check.', '## Finish', 'who: same as Read', 'sees: Read, Check', '', 'Finish.', '# Example', 'Done.',
    ];
    const workflow = read('workflow', file(['title: Readers', 'min-agents: 2', 'skills: [short]'], body.join('\n')));
    expect(workflow).toMatchObject({ text: '', sample: 'Done.', minAgents: 2, skills: ['short'] });
    expect(workflow.steps).toEqual([
      { title: 'Read', agents: 2, who: 'any', reads: 'conversation', text: 'Read it.\n\nAll of it.' },
      { title: 'Think', agents: 'all', who: { not: [1] }, reads: [1], text: 'Think.' },
      { title: 'Check', agents: 1, who: 'codex', reads: 'conversation', text: 'Check.', role: 'critic' },
      { title: 'Finish', agents: 1, who: { same: 1 }, reads: [1, 3], text: 'Finish.' },
    ]);
  });

  it.each([
    ['daily 18:30', { every: 'day', at: '18:30' }],
    ['weekdays 06:50', { every: 'week', days: [1, 2, 3, 4, 5], at: '06:50' }],
    ['sunday 08:00', { every: 'week', days: [7], at: '08:00' }],
    ['monthly last 09:00', { every: 'month', day: 'last', at: '09:00' }],
    ['monthly 1 09:00', { every: 'month', day: 1, at: '09:00' }],
  ])('is read as a scheduled task: %s', (when, rule) => {
    const head = [`when: ${when}`, 'useful-for: 5 hours', 'remembers: 3', 'tell: news', 'needs: [web]'];
    expect(read('schedule', file(head)).schedule).toEqual({ rule, usefulMinutes: 300, tell: 'news', remembers: 3 });
    const plain = read('schedule', file([`when: ${when}`, 'useful-for: 1 day', 'workflow: readers'], ''));
    expect(plain.schedule).toEqual({ rule, usefulMinutes: 1440, tell: 'always', remembers: 0, workflowId: 'readers' });
  });

  it.each<[LibraryKind, string, string]>([
    ['role', file(['colour: red']), 'Nobody knows the key "colour".'],
    ['role', file(['when: daily 18:30']), 'Nobody knows the key "when".'],
    ['role', file([]).replace('name: it', 'name: other'), '"name" has to be "it", like the file.'],
    ['role', file(['group: home']), '"group" can only be "code".'],
    ['role', file([], ''), 'The file: Say in a line or two what it should do.'],
    ['role', file([`title: ${'x'.repeat(41)}`]), 'title: '],
    ['role', file(['needs: [everything]']), 'needs.0: '],
    ['role', file(['prefer: [somebody]']), 'prefer.0: '],
    ['skill', file(['metadata:', '  ai-collab-colour: red']), 'Nobody knows the key "colour".'],
    ['workflow', file([], 'Just text'), 'A workflow begins with its first step, "## Title".'],
    ['workflow', file([], '## Read\nagents: 5\n\nx'), 'steps.0.agents: '],
    ['workflow', file([], '## Read\nagents: many\n\nx'), '"agents: many" has to be a number or "all".'],
    ['workflow', file([], '## Read\nRead it.\n\nx'), 'Step "Read": "Read it." cannot be read.'],
    ['workflow', file([], '## Read\nsees: Write\n\nx\n## Write\n\nx'), 'There is no step "Write" before this one.'],
    ['workflow', file([], '## Read\nwho: nobody\n\nx'), 'steps.0.who: '],
    ['workflow', file([], '## Read'), 'steps.0.text: '],
    ['workflow', file([], Array.from({ length: 7 }, (_, i) => `## S${i}\n\nx`).join('\n')), 'steps: '],
    ['schedule', file(['when: hourly', 'useful-for: 1 day']), '"when: hourly" cannot be read.'],
    ['schedule', file(['when: daily 25:00', 'useful-for: 1 day']), 'schedule.rule.at: '],
    ['schedule', file(['when: monthly 31 09:00', 'useful-for: 1 day']), 'schedule.rule.day: '],
    ['schedule', file(['when: daily 18:30', 'useful-for: a while']), '"useful-for" has to be hours or days, such as "5 hours".'],
  ])('is refused as a %s when something in it is wrong', (kind, text, problem) => {
    expect(refusal(kind, text)).toContain(problem);
  });
});

describe('a skill from elsewhere', () => {
  it('gets its words for the app from its own, and what is not known is named', () => {
    const description = `Makes a table of prices. ${'Use it for offers. '.repeat(10)}`;
    const text = `---\nname: price-table\ndescription: ${description}\nversion: 3\nmetadata:\n  ai-collab-group: home\n---\nMake a table.`;
    const { item, leftOut } = readItem('skill', 'some-id', text, { lenient: true });
    expect(item).toMatchObject({ id: 'some-id', title: 'Price table', ask: 'Ask anything…', text: 'Make a table.', description: description.trim() });
    expect(item.card).toMatch(/^Makes a table of prices\. .*…$/);
    expect(item.card.length).toBeLessThanOrEqual(120);
    expect(item.group).toBeUndefined();
    expect(leftOut).toEqual(['version']);
  });
});

describe('the folder with what comes with the app', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

  it('is read whole, and a file that is wrong is left out and told', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-library-'));
    dirs.push(dir);
    const add = (name: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    };
    add('agents/it.md', file([]));
    add('agents/broken.md', file([]));
    add('agents/notes.txt', 'no');
    add('skills/it/SKILL.md', file(['description: Does it.']));
    add('skills/it/scripts/run.sh', 'exit 1');
    add('skills/empty/notes.md', 'no');
    const problems: string[][] = [];
    const found = readShipped(dir, (...problem) => problems.push(problem));
    expect(found.map(({ item }) => [item.kind, item.id, item.files])).toEqual([['role', 'it', undefined], ['skill', 'it', undefined]]);
    expect(problems).toEqual([['agents/broken.md', '"name" has to be "broken", like the file.']]);
    expect(readShipped(path.join(dir, 'nowhere'), () => {})).toEqual([]);
  });

  it('has a digest that changes with the words an agent gets, and with nothing else', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-library-'));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, 'agents'));
    const digest = (text: string) => {
      fs.writeFileSync(path.join(dir, 'agents/it.md'), text);
      return readShipped(dir, () => {})[0]!.digest;
    };
    const first = digest(file(['title: One']));
    expect(digest(file(['title: Two', 'group: code'], 'Do it well.\n\n# Example\nNew'))).toBe(first);
    expect(digest(file(['title: One'], 'Do it better.'))).not.toBe(first);
  });

  it('can be read without a problem in this repository', () => {
    const problems: string[][] = [];
    const found = readShipped(path.resolve('library'), (...problem) => problems.push(problem));
    expect(problems).toEqual([]);
    expect(found.length).toBeGreaterThan(20);
  });
});
