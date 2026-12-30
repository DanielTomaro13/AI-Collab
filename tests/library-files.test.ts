import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_DIR } from '../bench/server.js';
import { readItem } from '../src/server/library/read-item.js';
import { readShipped } from '../src/server/library/shipped.js';
import type { LibraryItem, LibraryKind } from '../src/shared/library.js';

const problems: string[] = [];
const items = readShipped(path.join(REPO_DIR, 'library'), (file, problem) => problems.push(`${file}: ${problem}`)).map(
  ({ item }) => item,
);

/** Shorter than what the owner may write, because a turn also has to hold the owner's two lines and other texts. */
const MAX_TEXT = 2_500;
const FOR_CODE = [
  'bug-hunter', 'code-reviewer', 'explain-this-project', 'plan-a-change', 'project-check', 'try-a-change-yourself',
];
const BRANDS = /\b(claude|anthropic|chatgpt|gpt|codex|openai|gemini|antigravity|google|grok|xai|copilot)\b/i;

const named = (item: LibraryItem) => `${item.kind} ${item.id}`;
const has = (kind: LibraryItem['kind'], id: string) => items.some((item) => item.kind === kind && item.id === id);
const titlesOf = (item: LibraryItem) => (item.steps ?? []).map((step) => step.title);
const wordsOf = (item: LibraryItem) => [item.text, ...(item.steps ?? []).map((step) => step.text)].join('\n');
const everything = (item: LibraryItem) =>
  [item.title, item.card, item.description, item.ask, item.example, item.sample, ...titlesOf(item), wordsOf(item)].join('\n');

describe('what comes with the app', () => {
  it('reads without a problem, with every kind there', () => {
    expect(problems).toEqual([]);
    const lying = (folder: string) =>
      fs.readdirSync(path.join(REPO_DIR, 'library', folder)).filter((name) => !name.startsWith('.')).sort();
    const read = (kind: LibraryKind, ending = '') =>
      items.filter((item) => item.kind === kind).map(({ id }) => `${id}${ending}`).sort();
    const found = [read('role', '.md'), read('skill'), read('workflow', '.md'), read('schedule', '.md')];
    expect(found).toEqual(['agents', 'skills', 'workflows', 'schedules'].map(lying));
    expect(found).not.toContainEqual([]);
  });

  it('has no id and no title twice, so nobody takes one thing for another', () => {
    for (const key of ['id', 'title'] as const) {
      const all = items.map((item) => item[key].toLowerCase());
      expect(all.filter((value, i) => all.indexOf(value) !== i)).toEqual([]);
    }
  });

  it.each(items.map((item) => [named(item), item] as const))('%s is short, and shows what it is good for', (_, item) => {
    for (const text of [item.text, ...(item.steps ?? []).map((step) => step.text)]) {
      expect(text.length).toBeLessThanOrEqual(MAX_TEXT);
    }
    expect(item.card).toMatch(/\.$/);
    expect(item.ask).not.toBe('Ask anything…');
    expect(item.example).not.toBe('');
    expect(item.sample).not.toBe('');
  });

  it('names only roles, skills and workflows that come along', () => {
    for (const item of items) {
      for (const id of item.skills ?? []) expect(has('skill', id), `${named(item)}: ${id}`).toBe(true);
      for (const { role } of item.steps ?? []) if (role) expect(has('role', role), `${named(item)}: ${role}`).toBe(true);
      const workflowId = item.schedule?.workflowId;
      if (workflowId) expect(has('workflow', workflowId), `${named(item)}: ${workflowId}`).toBe(true);
    }
  });

  it('puts what needs a project with code under a heading of its own', () => {
    expect(items.filter((item) => item.group === 'code').map((item) => item.id)).toEqual(expect.arrayContaining(FOR_CODE));
  });

  it('works with every agent, so no text names one', () => {
    for (const item of items) expect(BRANDS.exec(everything(item))?.[0], named(item)).toBeUndefined();
  });

  it('holds no address of a real person or page', () => {
    for (const item of items) {
      const text = everything(item);
      const hosts = [...text.matchAll(/\bhttps?:\/\/([^\s/):]+)/g)].map(([, host]) => host);
      expect(hosts.filter((host) => host !== 'localhost' && host !== 'example.org'), named(item)).toEqual([]);
      const mail = [...text.matchAll(/[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g)].map(([, host = '']) => host);
      expect(mail.filter((host) => !/(^|\.)(example|invalid)$/.test(host)), named(item)).toEqual([]);
      expect(text.match(/\+?\d(?:[ ./-]?\d){8,}/), named(item)).toBeNull();
    }
  });

  it('is copied beside the built app, which looks for it there', () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['build:server']).toContain('rm -rf dist/library && cp -R library dist/library');
  });
});

describe('the guide to one\'s own', () => {
  const guide = fs.readFileSync(path.join(REPO_DIR, 'docs', 'library.md'), 'utf8');

  it.each<[LibraryKind, RegExp]>([
    ['role', /`library\/agents\/(\S+)\.md`/],
    ['skill', /`library\/skills\/(\S+)\/SKILL\.md`/],
    ['workflow', /`library\/workflows\/(\S+)\.md`/],
    ['schedule', /`library\/schedules\/(\S+)\.md`/],
  ])('has an example of a %s that the app can read', (kind, name) => {
    const place = name.exec(guide)!;
    const [, file = ''] = /```markdown\n([^]*?)```/.exec(guide.slice(place.index))!;
    const { item } = readItem(kind, place[1]!, file);
    expect(item).toMatchObject({ kind, id: place[1] });
    expect(item.example).not.toBe('');
    expect(has(kind, item.id)).toBe(false);
  });
});
