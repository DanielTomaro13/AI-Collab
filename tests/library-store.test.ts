import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIBRARY_LIMITS, type LibraryItem, type LibraryKind } from '../src/shared/library.js';
import { DbClient } from '../src/server/db/client.js';
import type { Original } from '../src/server/library/shipped.js';
import { LibraryStore } from '../src/server/library/store.js';

const item = (id: string, title: string, text = `WORDS OF ${title}`, more: Partial<LibraryItem> = {}): LibraryItem => ({
  kind: 'role', id, title, card: `About ${title}.`, description: '', ask: 'Paste it…', example: '', sample: '',
  needs: [], helps: [], prefer: [], text, ...more,
});
const ours = (what: LibraryItem, digest = `v1 ${what.id}`): Original => ({ item: what, digest });
const EDITOR = ours(item('editor', 'Editor'));
const CRITIC = ours(item('critic', 'Critic'));

const dirs: string[] = [];
const open: DbClient[] = [];
/** Each look at the clock is a moment later than the one before. */
beforeEach(() => {
  let now = 1_900_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
});
afterEach(() => {
  vi.restoreAllMocks();
  open.splice(0).forEach((db) => db.close());
  dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

/** A store, and the same data as another program or a later version of the app sees it. */
function boot(originals: Original[] = [EDITOR, CRITIC], secretGuardMode: 'redact' | 'block' = 'redact') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-store-'));
  dirs.push(dir);
  const connect = (known: Original[]) => {
    const db = new DbClient(path.join(dir, 'ai-collab.db'));
    open.push(db);
    return new LibraryStore(db, known, { secretGuardMode });
  };
  return { store: connect(originals), again: (known = originals) => connect(known) };
}

const titles = (store: LibraryStore) => store.list().map((entry) => entry.item.title);
const refused = (act: () => unknown) => {
  try {
    act();
  } catch (err) {
    const { status, problem, message } = err as { status: number; problem: string; message: string };
    return [status, problem, message];
  }
  return null;
};

describe('what comes with the app', () => {
  it('is there as it is, and nothing is stored for it', () => {
    const { store } = boot();
    expect(store.list()).toEqual(
      [EDITOR, CRITIC].map(({ item }) => ({
        item, from: 'app', changed: false, newerOriginal: false, note: '', lastUsedAt: null, updatedAt: null,
      })),
    );
    expect(store.get('role', 'editor')?.item).toEqual(EDITOR.item);
    expect(store.get('skill', 'editor')).toBeUndefined();
    expect(store.textOf('role', 'nobody')).toBeUndefined();
  });

  it('gives its words for a turn, and remembers that it was used without counting as changed', () => {
    const { store } = boot();
    expect(store.textOf('role', 'editor')).toEqual({
      kind: 'role', id: 'editor', name: 'Editor', short: 'About Editor.', text: 'WORDS OF Editor',
    });
    const used = store.get('role', 'editor')!;
    expect(used.lastUsedAt).toBeGreaterThan(1_900_000_000_000);
    expect(used.updatedAt).toBeNull();
    // Another device has not heard of it yet, and may still be the first to change something.
    expect(store.save('role', 'editor', { note: 'British spelling.' }).note).toBe('British spelling.');
  });

  it('takes the two lines of the owner along, and still gets better with an update', () => {
    const { store, again } = boot();
    store.save('role', 'editor', { note: '  I run a bakery.\nBritish spelling. ' });
    const better = ours(item('editor', 'Editor', 'BETTER WORDS'), 'v2');
    const later = again([better, CRITIC]);
    expect(later.get('role', 'editor')).toMatchObject({ from: 'app', changed: false, newerOriginal: false });
    const { text } = later.textOf('role', 'editor')!;
    expect(text).toMatch(/^BETTER WORDS\n\nThe user has added this\..*:\nI run a bakery\.\nBritish spelling\.$/);
  });
});

describe('words that the owner changed', () => {
  const mine = item('editor', 'Editor', 'MY WORDS');

  it('count until they are put back, and the two lines stay', () => {
    const { store } = boot();
    const noted = store.save('role', 'editor', { note: 'Short.' });
    const changed = store.save('role', 'editor', { item: mine }, noted.updatedAt!);
    expect(changed).toMatchObject({ from: 'app', changed: true, newerOriginal: false, note: 'Short.', original: EDITOR.item });
    expect(store.list()[0]).toEqual(changed);
    expect(store.textOf('role', 'editor')!.text).toContain('MY WORDS');
    store.remove('role', 'editor');
    const back = store.get('role', 'editor')!;
    expect(back).toMatchObject({ item: EDITOR.item, changed: false, note: 'Short.' });
    // Undo
    expect(store.save('role', 'editor', { item: mine }, back.updatedAt!)).toMatchObject({ changed: true, note: 'Short.' });
  });

  it('are the original again when they are the same', () => {
    const { store } = boot();
    const changed = store.save('role', 'editor', { item: mine });
    const back = store.save('role', 'editor', { item: { ...EDITOR.item } }, changed.updatedAt!);
    expect(back).toMatchObject({ changed: false, updatedAt: null });
    expect(back.original).toBeUndefined();
  });

  it('are never written over by an update, which only tells that there is a newer original', () => {
    const { store, again } = boot();
    store.save('role', 'editor', { item: mine });
    const better = ours(item('editor', 'Editor', 'BETTER WORDS'), 'v2');
    const later = again([better, CRITIC]);
    const seen = later.get('role', 'editor')!;
    expect(seen).toMatchObject({ item: mine, changed: true, newerOriginal: true, original: better.item });
    // "Keep mine"
    expect(later.save('role', 'editor', { item: mine }, seen.updatedAt!)).toMatchObject({ item: mine, newerOriginal: false });
  });

  it('become a thing of the owner when an update no longer brings the original', () => {
    const { store, again } = boot();
    store.save('role', 'editor', { item: mine });
    store.save('role', 'critic', { note: 'Be kind.' });
    const later = again([]);
    expect(later.list()).toMatchObject([{ item: mine, from: 'own', changed: false }]);
    expect(later.get('role', 'critic')).toBeUndefined();
    expect(again().get('role', 'critic')?.note).toBe('Be kind.');
    later.remove('role', 'editor');
    expect(later.list()).toEqual([]);
  });
});

describe('something of the owner', () => {
  it('is made, renamed and deleted, and stands before the rest, last used first', () => {
    const { store } = boot();
    const first = store.save('role', 'own-1', { item: item('x', 'Planner') });
    expect(first).toMatchObject({ item: { id: 'own-1', title: 'Planner' }, from: 'own', changed: false });
    store.save('role', 'own-2', { item: item('own-2', 'Cook') });
    expect(titles(store)).toEqual(['Cook', 'Planner', 'Editor', 'Critic']);
    store.save('role', 'own-1', { item: item('own-1', 'Gardener') }, first.updatedAt!);
    expect(titles(store)).toEqual(['Gardener', 'Cook', 'Editor', 'Critic']);
    store.remove('role', 'own-1');
    store.remove('role', 'own-1');
    expect(titles(store)).toEqual(['Cook', 'Editor', 'Critic']);
  });

  it('has a name of its own among its kind, whatever the capitals', () => {
    const { store } = boot();
    store.save('role', 'own-1', { item: item('own-1', 'Planner') });
    expect(refused(() => store.save('role', 'own-2', { item: item('own-2', ' planner') }))?.slice(0, 2)).toEqual([422, 'title_taken']);
    expect(refused(() => store.save('role', 'own-2', { item: item('own-2', 'EDITOR') }))).toEqual([
      422, 'title_taken', '"EDITOR" is taken already. Choose another name.',
    ]);
    expect(refused(() => store.save('role', 'editor', { item: item('editor', 'Planner') }))?.[1]).toBe('title_taken');
    store.save('skill', 'own-2', { item: item('own-2', 'Planner', 'x', { kind: 'skill' }) });
    // A name that ours no longer has is free.
    store.save('role', 'editor', { item: item('editor', 'My editor') });
    store.save('role', 'own-3', { item: item('own-3', 'Editor') });
    store.remove('role', 'editor');
    expect(titles(store)).toEqual(['Editor', 'Planner', 'Planner', 'Critic']);
  });

  it('stays the only one of its name when one of ours comes later, and can still be changed', () => {
    const { store, again } = boot();
    const own = store.save('role', 'own-1', { item: item('own-1', 'Planner', 'MINE') });
    const later = again([EDITOR, ours(item('planner', 'Planner', 'OURS'))]);
    expect(later.list().map(({ item }) => item.text)).toEqual(['MINE', 'WORDS OF Editor']);
    const noted = later.save('role', 'own-1', { note: 'Weeks begin on Monday.' }, own.updatedAt!);
    const changed = later.save('role', 'own-1', { item: item('own-1', 'Planner', 'MINE, BETTER') }, noted.updatedAt!);
    later.save('role', 'own-1', { item: item('own-1', 'My planner', 'MINE') }, changed.updatedAt!);
    expect(titles(later)).toEqual(['My planner', 'Editor', 'Planner']);
  });

  it('is refused when it is too long or one too many', () => {
    const { store } = boot();
    const save = (text: string, more: Partial<LibraryItem> = {}, change = {}) =>
      refused(() => store.save('role', 'own', { item: item('own', 'Own', text, more), ...change }));
    expect(save('x'.repeat(LIBRARY_LIMITS.own + 1))).toEqual([422, 'too_long', 'This text is too long. 4,000 characters are possible.']);
    const step = { title: 'Read', agents: 1, who: 'any' as const, reads: 'conversation' as const, text: 'x'.repeat(3_001) };
    expect(save('', { steps: [step] })?.[2]).toContain('3,000');
    expect(refused(() => store.save('role', 'editor', { note: 'x'.repeat(501) }))?.[2]).toContain('500');
    const source = { link: 'https://example.com/skills', leftOut: ['3 scripts'] };
    const files = [{ path: 'notes.md', text: 'y'.repeat(10_000) }];
    expect(save('x'.repeat(10_001), { files }, { source })?.[2]).toContain('20,000');
    expect(save('x'.repeat(10_000), { files }, { source })).toBeNull();
    expect(store.get('role', 'own')?.source).toEqual(source);
    expect(store.textOf('role', 'own')!.text).toContain('\n\n# File: notes.md\n\nyyy');

    for (let n = 1; n < LIBRARY_LIMITS.items; n += 1) store.save('role', `own-${n}`, { item: item('', `Own ${n}`) });
    expect(refused(() => store.save('role', 'more', { item: item('more', 'More') }))?.[1]).toBe('too_many_items');
    expect(refused(() => store.save('role', 'editor', { item: item('editor', 'Editor', 'MINE') }))).toBeNull();
    expect(refused(() => store.save('skill', 'more', { item: item('more', 'More', 'x', { kind: 'skill' }) }))).toBeNull();
  });
});

describe('two devices', () => {
  it('never write over each other, and a request that is repeated changes nothing', () => {
    const { store } = boot();
    const { updatedAt } = store.save('role', 'editor', { note: 'One.' });
    expect(store.save('role', 'editor', { note: 'One.' }).updatedAt).toBe(updatedAt);
    expect(refused(() => store.save('role', 'editor', { note: 'Two.' }))).toEqual([
      409, 'changed_elsewhere', 'This was changed on another device a moment ago. Here is the newer version.',
    ]);
    const second = store.save('role', 'editor', { note: 'Two.' }, updatedAt!);
    expect(second.updatedAt).toBeGreaterThan(updatedAt!);
    expect(refused(() => store.save('role', 'editor', { item: item('editor', 'Editor', 'X') }, updatedAt!))?.[1]).toBe('changed_elsewhere');
    expect(store.get('role', 'editor')?.note).toBe('Two.');
  });

  it('learn that something was deleted in between, and can make it again', () => {
    const { store } = boot();
    const own = item('own', 'Own');
    const { updatedAt } = store.save('role', 'own', { item: own });
    store.remove('role', 'own');
    expect(refused(() => store.save('role', 'own', { item: own }, updatedAt!))).toEqual([404, 'gone', 'This is not in your library any more.']);
    expect(refused(() => store.save('role', 'own', { note: 'x' }))?.[1]).toBe('gone');
    expect(store.save('role', 'own', { item: own }).item).toEqual(own);
  });

  it('bring back something taken in from elsewhere whole, although they do not know where it came from', () => {
    const { store } = boot();
    const long = item('own', 'Table', 'x'.repeat(10_000), { kind: 'skill' });
    const source = { link: 'https://example.com/skills', leftOut: [] };
    store.save('skill', 'own', { item: long, source });
    store.remove('skill', 'own');
    expect(store.save('skill', 'own', { item: long })).toMatchObject({ item: long, source });
  });

  it('see what another program on the Mac adds, at once', () => {
    const { store, again } = boot();
    again().save('skill', 'own', { item: item('own', 'Table', 'x', { kind: 'skill' }), source: { link: 'https://example.com', leftOut: [] } });
    expect(titles(store)).toEqual(['Table', 'Editor', 'Critic']);
  });
});

describe('something that an update no longer brings', () => {
  it('keeps the two lines of the owner, and cannot be changed while nobody sees it', () => {
    const { store, again } = boot();
    const { updatedAt } = store.save('role', 'editor', { note: 'British spelling.' });
    const without = again([CRITIC]);
    expect(titles(without)).toEqual(['Critic']);
    expect(refused(() => without.save('role', 'editor', { note: 'Short.' }, updatedAt!))?.[1]).toBe('gone');
    expect(refused(() => without.save('role', 'editor', { note: 'Short.' }))?.[1]).toBe('gone');
    expect(again().get('role', 'editor')?.note).toBe('British spelling.');
    // A device that still had it open can keep it as something of the owner.
    expect(without.save('role', 'editor', { item: EDITOR.item })).toMatchObject({ from: 'own', note: 'British spelling.' });
  });
});

describe('a key among the words', () => {
  const key = `sk-ant-api03-${'A1b2C3d4'.repeat(12)}-Qw`;
  const everywhere = item('own', `Own ${'x'.repeat(5)}`, `Use ${key}`, {
    card: `Use ${key}`.slice(0, 120), description: key, ask: key, example: key, sample: key,
    files: [{ path: 'a.md', text: key }],
    steps: [{ title: 'Read', agents: 1, who: 'any', reads: 'conversation', text: key }],
  });

  it('is taken out before anything is stored, or refused', () => {
    const { store } = boot();
    store.save('role', 'own', { item: everywhere, note: key });
    store.save('role', 'editor', { note: key });
    expect(JSON.stringify(store.list())).not.toContain('sk-ant');
    expect(JSON.stringify(store.list())).toContain('REDACTED');
    const strict = boot([EDITOR], 'block').store;
    expect(refused(() => strict.save('role', 'editor', { note: key }))?.[0]).toBe(422);
    expect(strict.get('role', 'editor')?.note).toBe('');
  });
});

describe('a row that cannot be read any more', () => {
  it('does not take the rest of the library with it', () => {
    const { store } = boot();
    const kind: LibraryKind = 'role';
    store.save(kind, 'own', { item: item('own', 'Own') });
    open[0]!.run(`UPDATE library_items SET item_json = '{"kind":"role"}'`);
    expect(titles(store)).toEqual(['Editor', 'Critic']);
  });
});
