import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { LIBRARY_LIMITS, type LibraryEntry, type LibraryKind } from '../../shared/library.js';
import { teamNameKey as titleKey } from '../../shared/saved-teams.js';
import { LibraryFileError } from '../library/read-item.js';
import type { Library } from '../library/types.js';
import { splitWords } from './found-here.js';
import { PageError, typedIn, wordsOf, type Desk, type Giving } from './mac-page-desk.js';
import type { Outcome } from './mac-page-jobs.js';
import { bringOver, isConnected } from './mac-page-programs.js';
import { dropSheet, lookSheet, pickSheet, skillsSheet } from './mac-page-skill-views.js';
import type { Typed } from './mac-page-views.js';
import type { FetchOptions } from './parcel-files.js';
import { alreadyThere, readParcel, takeParcel, type Parcel, type ParcelList, type ParcelSource } from './parcel.js';
import { count } from './words.js';

const KEPT = 20;

/** A link, or a path as it is typed, dropped or copied. */
function readSource(typed: string): ParcelSource {
  const from = typed.trim();
  if (!from) throw new PageError('Enter a link or a folder first.');
  if (/^(?:\/|~|["'])/.test(from)) return { folder: /^["']|\\ /.test(from) ? (splitWords(from)[0] ?? '') : from };
  if (/^git@|^ssh:/.test(from)) throw new PageError('This link needs a sign-in. Use the one that begins with https://.');
  return { link: from };
}

/** Taking over what somebody else wrote for agents. */
export function skillRoutes(app: Hono, desk: Desk, giving: Giving, library: Library, fetching: Pick<FetchOptions, 'home'> = {}): void {
  const { base, store } = desk;
  /** What was read stays here as it was shown, so exactly that goes into the library. */
  const parcels = new Map<string, Parcel | ParcelList>();
  const taken = (): LibraryEntry[] => library.list().filter(({ source }) => source !== undefined);

  const look = async (source: ParcelSource, signal: AbortSignal, otherwise: string): Promise<Outcome> => {
    try {
      const parcel = await readParcel(source, { ...fetching, signal });
      const id = randomUUID();
      parcels.set(id, parcel);
      if (parcels.size > KEPT) parcels.delete(parcels.keys().next().value!);
      return { to: `/skills/${'entries' in parcel ? 'pick' : 'look'}/${id}` };
    } catch (error) {
      return { to: desk.pathWith(otherwise, { words: error instanceof LibraryFileError ? error.message : wordsOf(error) }) };
    }
  };

  app.get('/skills', (c) => desk.show(c, skillsSheet(base, taken(), {}, desk.noteOf(c))));
  app.post('/skills', async (c) => {
    const typed = await typedIn(c);
    let source: ParcelSource;
    try {
      source = readSource(typed.from ?? '');
    } catch (error) {
      return desk.show(c, skillsSheet(base, taken(), typed, { words: wordsOf(error) }), 422);
    }
    return desk.work(c, 'Reading', 'It is only read. Nothing in it is started.', (signal) => look(source, signal, '/skills'));
  });

  app.get('/skills/pick/:id', (c) => {
    const [id, list] = [c.req.param('id'), parcels.get(c.req.param('id'))];
    return list && 'entries' in list ? desk.show(c, pickSheet(base, id, list, c.req.query('find') ?? '', desk.noteOf(c))) : desk.go(c, '/skills');
  });
  app.post('/skills/pick/:id', async (c) => {
    const [id, list] = [c.req.param('id'), parcels.get(c.req.param('id'))];
    const source = list && 'entries' in list ? list.entries[Number((await typedIn(c)).at)]?.source : null;
    if (!source) return desk.go(c, '/skills');
    return desk.work(c, 'Reading', 'It is only read. Nothing in it is started.', (signal) => look(source, signal, `/skills/pick/${id}`));
  });

  /** The page of a parcel, with what the library has of it. */
  const show = (id: string, parcel: Parcel, typed: Typed, note: ReturnType<Desk['noteOf']>) => {
    const parts = [...parcel.skills, ...parcel.roles];
    const before = new Map(parts.flatMap((one) => {
      const entry = alreadyThere(one, library);
      return entry ? [[one.item.id, entry] as const] : [];
    }));
    return lookSheet(base, { id, parcel, before, taken: namesTaken(parcel, before, library), isConnected: (what) => isConnected(store, what), typed, note });
  };
  const parcelAt = (id: string): Parcel | null => {
    const parcel = parcels.get(id);
    return parcel && !('entries' in parcel) ? parcel : null;
  };

  app.get('/skills/look/:id', (c) => {
    const [id, parcel] = [c.req.param('id'), parcelAt(c.req.param('id'))];
    return parcel ? desk.show(c, show(id, parcel, {}, desk.noteOf(c))) : desk.go(c, '/skills');
  });
  app.post('/skills/look/:id', async (c) => {
    const [id, parcel, typed] = [c.req.param('id'), parcelAt(c.req.param('id')), await typedIn(c)];
    if (!parcel) return desk.go(c, '/skills');
    const alone = [...parcel.skills, ...parcel.roles].find(({ link }) => link === typed.alone);
    if (alone) return desk.work(c, 'Reading', 'It is only read. Nothing in it is started.', (signal) => look(readSource(alone.link), signal, `/skills/look/${id}`));
    try {
      const words = `${take(parcel, typed)} in the Library of the app now.`;
      return desk.go(c, parcel.connections.length > 0 ? `/skills/look/${id}` : '/skills', { words, kind: 'good' });
    } catch (error) {
      return desk.show(c, show(id, parcel, typed, { words: wordsOf(error) }), 422);
    }
  });

  function take(parcel: Parcel, typed: Typed): string {
    const named = (parts: Parcel['skills']): Parcel['skills'] => parts.map((one) => {
      const name = typed[`name.${one.item.id}`]?.trim();
      // An own name stays also when a newer version comes.
      const title = alreadyThere(one, library)?.item.title ?? (name || one.item.title);
      return { ...one, item: { ...one.item, title } };
    });
    const isWanted = (one: Parcel['skills'][number]): boolean => !one.isPartial && typed[`take.${one.item.id}`] === 'yes';
    const next = { ...parcel, skills: named(parcel.skills.filter(isWanted)), roles: named(parcel.roles.filter(isWanted)) };
    const titles = [...next.skills, ...next.roles].map(({ item }) => item.title);
    if (titles.length === 0) throw new PageError('Tick what you want to have.');
    desk.db.transaction(() => takeParcel(next, { skills: next.skills.map(({ item }) => item.id), roles: next.roles.map(({ item }) => item.id) }, library));
    return titles.length === 1 ? `“${titles[0]}” is` : `${count(titles.length, 'text')} are`;
  }

  app.post('/skills/look/:id/connect', async (c) => {
    const [id, parcel] = [c.req.param('id'), parcelAt(c.req.param('id'))];
    const found = parcel?.connections[Number((await typedIn(c)).at)];
    if (!parcel || !found || found.what.kind === 'no') return desk.go(c, '/skills');
    return bringOver(c, desk, giving, found.name, found.what, `/skills/look/${id}`, parcel.name);
  });

  const ownEntry = (kind: string, id: string): LibraryEntry | undefined => taken().find(({ item }) => item.kind === kind && item.id === id);
  app.get('/skills/remove/:kind/:id', (c) => {
    const entry = ownEntry(c.req.param('kind'), c.req.param('id'));
    return entry ? desk.show(c, dropSheet(base, entry)) : desk.go(c, '/skills');
  });
  app.post('/skills/remove/:kind/:id', (c) => {
    const entry = ownEntry(c.req.param('kind'), c.req.param('id'));
    if (entry) library.remove(entry.item.kind as LibraryKind, entry.item.id);
    return desk.go(c, '/skills', entry ? { words: `“${entry.item.title}” is removed.`, kind: 'good' } : undefined);
  });
}

/** What needs another name, because something else has it, and what it could be called. */
function namesTaken(parcel: Parcel, before: ReadonlyMap<string, LibraryEntry>, library: Library): Map<string, string> {
  const names = new Map<string, string>();
  const others = new Set(library.list().map(({ item }) => `${item.kind} ${titleKey(item.title)}`));
  for (const { item } of [...parcel.skills, ...parcel.roles]) {
    if (before.has(item.id)) continue;
    const isFree = (title: string): boolean => !others.has(`${item.kind} ${titleKey(title)}`);
    if (!isFree(item.title)) {
      const short = (n: number): string => {
        const end = ` (${parcel.name === item.title || n > 1 ? n + 1 : parcel.name.slice(0, 15)})`;
        return `${item.title.slice(0, LIBRARY_LIMITS.title - end.length)}${end}`;
      };
      let n = 1;
      while (!isFree(short(n))) n += 1;
      names.set(item.id, short(n));
    }
    others.add(`${item.kind} ${titleKey(names.get(item.id) ?? item.title)}`);
  }
  return names;
}
