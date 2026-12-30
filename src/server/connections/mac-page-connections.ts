import type { Context, Hono } from 'hono';
import { html } from 'hono/html';
import { sayTasksPause } from '../../shared/connection-words.js';
import type { ToolRule } from '../../shared/connections.js';
import { KNOWN_SERVICES } from '../../shared/known-services.js';
import { PROVIDER_IDS } from '../../shared/types.js';
import { Repository } from '../db/repo.js';
import { ScheduleStore } from '../schedules/store.js';
import { splitAddress } from './address.js';
import type { ConnectionDesk } from './mac-page.js';
import { PageError, typedIn, wordsOf, type Desk } from './mac-page-desk.js';
import { devicesThatSayYes } from './mac-page-questions.js';
import {
  addressSheet, agentsSheet, back, chooseSheet, connectedSheet, connectionSheet, freeingSheet, keySheet, newKeysSheet, removeSheet,
  signInAgainSheet, signInSheet, startSheet, toolsSheet, type Field, type Note, type Typed,
} from './mac-page-views.js';
import { checkAddress } from './safe-fetch.js';
import { plainText } from './tools.js';
import { ServiceError, type ConnectionKeys, type ConnectionRecord, type ConnectionTool, type ToolChange } from './types.js';
import { isUnfinished } from './words.js';

const RULES: readonly string[] = ['off', 'ask', 'free'] satisfies ToolRule[];
/** The app sets these itself, or they belong to the way a request travels. */
const CLOSED_HEADER = /^(?:host|content-.*|accept.*|connection|transfer-encoding|user-agent|cookie|mcp-.*|origin|referer|te|upgrade|proxy-.*)$/i;

/** Without what gets in when a key is copied, and without the word that the app puts in front itself. */
function cleanKey(typed: string, prefix = ''): string {
  const key = typed.replace(/[\r\n]+/g, '').trim();
  const bare = prefix && key.toLowerCase().startsWith(prefix.toLowerCase()) ? key.slice(prefix.length).trim() : key;
  if (!bare) throw new PageError('Paste the key first.');
  if (!/^[\x21-\x7e][\x20-\x7e]*$/.test(bare)) throw new PageError('There are characters in it that a key cannot have. Copy it once more.');
  return bare;
}

/** The header with a key for a service that the app does not know. */
function keyHeader(typed: Typed): Record<string, string> {
  const name = typed.header?.trim() || 'Authorization';
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,59}$/.test(name) || CLOSED_HEADER.test(name)) throw new PageError('The key cannot go into a field with this name.');
  const key = cleanKey(typed.key ?? '');
  // One word is the key alone. With two, the kind of key stands in front already.
  const isBare = name.toLowerCase() === 'authorization' && !/^\S+\s+\S/.test(key);
  return { [name]: isBare ? `Bearer ${key}` : key };
}

/** What the owner typed as the address, with what is usually left out. */
function readAddress(typed: Typed): { address: string; atHome: boolean } {
  const atHome = typed.home === 'yes';
  const words = typed.address?.trim() ?? '';
  if (!words) throw new PageError('Enter the address first.');
  return { address: /^[a-z][a-z0-9+.-]*:\/\//i.test(words) ? words : `${atHome ? 'http' : 'https'}://${words}`, atHome };
}

const nameFrom = (address: string): string => new URL(address).hostname.replace(/^(?:mcp|api|www)\.(?=.+\.)/, '');

/** What the form about the tools changes. Tools with news that were not decided on are left as they are. */
function readTools({ tools }: ConnectionRecord, typed: Typed, isFirst: boolean): { changes: ToolChange[]; freed: ConnectionTool[] } {
  const freed: ConnectionTool[] = [];
  const changes = tools.flatMap((tool): ToolChange[] => {
    const { name, digest, news } = tool;
    if (news === 'gone') return typed[`gone.${digest}`] ? [{ name, digest }] : [];
    const chosen = typed[`rule.${digest}`] ?? '';
    if (!RULES.includes(chosen)) return [];
    const looks = typed[`looks.${digest}`] === 'yes';
    const isNamed = tool.looks && tool.rule !== 'free' && (isFirst || !news);
    let rule = typed.freeAll === 'yes' && isNamed && looks && chosen !== 'off' ? 'free' : (chosen as ToolRule);
    const wasFree = tool.rule === 'free' && !tool.looks;
    if (rule === 'free' && !looks && !wasFree && !tool.unusable) {
      if (typed.sure === 'ask') rule = 'ask';
      else freed.push(tool);
    }
    return [{ name, digest, rule, looks }];
  });
  return { changes, freed: typed.sure === 'yes' ? [] : freed };
}

/** The start of the page, the steps to a new connection, and everything about one that is there. */
export function connectionRoutes(app: Hono, desk: Desk, connections: ConnectionDesk): void {
  const { base, store } = desk;
  const connectionOf = (c: Context): ConnectionRecord => connections.known(c.req.param('id') ?? '');
  const knownService = (key: string | undefined) => {
    const service = KNOWN_SERVICES.find((one) => one.key === key);
    if (!service) throw new PageError('The app does not know this service.');
    return service;
  };
  const changedMeanwhile: Note = { words: 'Something changed while you were looking, so nothing was saved. Please look at it once more.' };

  app.get('/', (c) => {
    const questions = store.waiting().reduce((sum, { calls }) => sum + calls, 0);
    return desk.show(c, startSheet(base, { connections: store.list(), questions, note: desk.noteOf(c) }));
  });
  app.get('/new', (c) => desk.show(c, chooseSheet(base, store.list(), desk.noteOf(c))));

  app.post('/new/known', async (c) => {
    const service = knownService((await typedIn(c)).service);
    if (service.how === 'key') return desk.go(c, `/new/key/${service.key}`);
    return desk.work(c, `Connecting ${service.name}`, 'This takes a few seconds.', (signal) =>
      connections.connect({ name: service.name, service: service.key, kind: 'web', target: { url: service.url }, fromPlugin: null }, {}, {
        signal,
        otherwise: (problem) => ({ to: desk.pathWith('/new', { words: `${service.name}: ${problem}` }) }),
      }),
    );
  });

  const newKeySheet = (key: string | undefined, note: Note | null) => {
    const service = knownService(key);
    return keySheet({
      name: service.name,
      action: `${base}/new/key/${service.key}`,
      back: back(base, '/new', 'Connect a service'),
      goesTo: new URL(service.url).host,
      help: service.keyHelp,
      isFirst: true,
      note,
    });
  };
  app.get('/new/key/:service', (c) => desk.show(c, newKeySheet(c.req.param('service'), desk.noteOf(c))));
  app.post('/new/key/:service', async (c) => {
    const service = knownService(c.req.param('service'));
    const { header, prefix = '' } = service.keyHelp!;
    const at = `/new/key/${service.key}`;
    let key: string;
    try {
      key = cleanKey((await typedIn(c)).key ?? '', prefix);
    } catch (error) {
      return desk.go(c, at, { words: wordsOf(error) });
    }
    return desk.work(c, `Connecting ${service.name}`, 'This takes a few seconds.', (signal) =>
      connections.connect({ name: service.name, service: service.key, kind: 'web', target: { url: service.url }, fromPlugin: null }, { headers: { [header]: `${prefix}${key}` } }, {
        signal,
        otherwise: (problem) => ({ to: desk.pathWith(at, { words: problem }) }),
      }),
    );
  });

  app.get('/new/address', (c) => {
    const { address, name, home, plugin } = c.req.query();
    return desk.show(c, addressSheet(base, { address: address ?? '', name: name ?? '', home: home ?? '', plugin: plugin ?? '' }, desk.noteOf(c)));
  });
  app.post('/new/address', async (c) => {
    const typed = await typedIn(c);
    const again = (problem: string) => addressSheet(base, typed, { words: problem });
    let address: string;
    let atHome: boolean;
    try {
      ({ address, atHome } = readAddress(typed));
      checkAddress(address, atHome ? new URL(address).origin : undefined);
    } catch (error) {
      return desk.show(c, again(error instanceof TypeError ? 'This is not a complete address.' : wordsOf(error)), 422);
    }
    const { target, keys } = splitAddress(address);
    const name = typed.name?.trim() || nameFrom(address);
    const service = KNOWN_SERVICES.find(({ url }) => url === target.url)?.key ?? null;
    return desk.work(c, `Connecting ${plainText(name, 50)}`, 'This takes a few seconds.', (signal) =>
      connections.connect({ name, service, kind: 'web', target: { ...target, ...(atHome ? { atHome } : {}) }, fromPlugin: typed.plugin || null }, keys, {
        signal,
        otherwise: (problem) => ({ show: again(problem) }),
      }),
    );
  });

  // --- One connection ---

  /** With `unreadable` nobody here can read them. The owner can still give new ones, or remove the connection. */
  const keysFor = (id: string): ConnectionKeys & { unreadable?: string } => {
    try {
      return desk.keys.read(id);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      return { unreadable: error.message };
    }
  };
  const accessOf = ({ id, kind, target, service, problem }: ConnectionRecord): 'sign_in' | 'key' | 'none' => {
    if ('variables' in target) return target.variables.length > 0 ? 'key' : 'none';
    const { signIn, headers, url, unreadable } = keysFor(id);
    const how = KNOWN_SERVICES.find(({ key }) => key === service)?.how;
    if (!signIn && (headers || url || target.restInKeys || how === 'key')) return 'key';
    return signIn || unreadable || how === 'sign_in' || problem?.kind === 'sign_in' || kind !== 'web' ? 'sign_in' : 'none';
  };

  app.get('/c/:id', (c) => {
    const connection = connectionOf(c);
    const { unreadable } = keysFor(connection.id);
    const note = desk.noteOf(c) ?? (unreadable ? { words: unreadable } : null);
    return desk.show(c, connectionSheet(base, connection, { access: accessOf(connection), note }));
  });
  app.post('/c/:id/look', (c) => {
    const { id, name } = connectionOf(c);
    return desk.work(c, `Looking at ${name}`, 'This takes a few seconds.', (signal) => connections.reachOrSay(id, signal));
  });

  app.get('/c/:id/sign-in', (c) => {
    const connection = connectionOf(c);
    const [way, note] = [connections.wayTo(connection.id), desk.noteOf(c)];
    return desk.show(c, way && !note ? signInSheet(base, connection, way, isUnfinished(connection)) : signInAgainSheet(base, connection, note));
  });
  app.post('/c/:id/sign-in', (c) => {
    const connection = connectionOf(c);
    desk.keys.clearUnreadable(connection.id);
    return desk.work(c, `Asking ${connection.name} where to sign in`, 'This takes a few seconds.', (signal) =>
      connections.beginSignIn(connection, signal).catch((error: unknown) => ({ to: desk.pathWith(`/c/${connection.id}/sign-in`, { words: wordsOf(error) }) })),
    );
  });

  const programKeys = (names: string[]): Field[] => names.map((name) => ({ name: `variable.${name}`, label: name, type: 'password', required: true }));
  app.get('/c/:id/key', (c) => {
    const connection = connectionOf(c);
    const { id, name, target, service } = connection;
    const note = desk.noteOf(c);
    if ('variables' in target) return desk.show(c, newKeysSheet(base, connection, programKeys(target.variables), note));
    if (target.restInKeys) {
      const isThere = keysFor(id).url !== undefined;
      const whole: Field = { name: 'address', label: 'The whole address', type: 'password', required: !isThere, hint: `It begins with ${target.url}.${isThere ? ' Leave it empty to keep the one that you entered.' : ''}` };
      const beside: Field = { name: 'key', label: 'A key beside it', type: 'password', hint: html`Only when the service gave you one that is not in the address. It goes only to <strong>${new URL(target.url).host}</strong>.` };
      return desk.show(c, newKeysSheet(base, connection, [whole, beside], note));
    }
    const help = KNOWN_SERVICES.find(({ key }) => key === service)?.keyHelp;
    return desk.show(c, keySheet({
      name, help, note, action: `${base}/c/${id}/key`, back: back(base, `/c/${id}`, name), goesTo: new URL(target.url).host, mayName: !help, isFirst: isUnfinished(connection),
    }));
  });
  const newKeys = ({ id, target, service }: ConnectionRecord, typed: Typed): ConnectionKeys => {
    if ('variables' in target) return { variables: Object.fromEntries(target.variables.map((name) => [name, cleanKey(typed[`variable.${name}`] ?? '')])) };
    if (target.restInKeys) {
      const { url, ...before } = desk.keys.read(id);
      const beside = typed.key?.trim() ? { headers: keyHeader(typed) } : before;
      if (url && beside !== before && !typed.address?.trim()) return { url, ...beside };
      const address = cleanKey(typed.address ?? '');
      if (!URL.canParse(address) || new URL(address).origin !== target.url) throw new PageError(`The address has to begin with ${target.url}.`);
      return { url: address, ...beside };
    }
    const help = KNOWN_SERVICES.find(({ key }) => key === service)?.keyHelp;
    return { headers: help ? { [help.header]: `${help.prefix ?? ''}${cleanKey(typed.key ?? '', help.prefix)}` } : keyHeader(typed) };
  };
  app.post('/c/:id/key', async (c) => {
    const connection = connectionOf(c);
    let next: ConnectionKeys;
    try {
      desk.keys.clearUnreadable(connection.id);
      next = newKeys(connection, await typedIn(c));
    } catch (error) {
      return desk.go(c, `/c/${connection.id}/key`, { words: wordsOf(error) });
    }
    return desk.work(c, `Trying the key with ${connection.name}`, 'This takes a few seconds.', (signal) => connections.changeKeys(connection, next, signal));
  });

  app.get('/c/:id/tools', (c) => {
    const connection = connectionOf(c);
    const startWith = c.req.query('all') === 'off' ? 'off' : 'ask';
    return desk.show(c, toolsSheet(base, connection, { isFirst: isUnfinished(connection), startWith, note: desk.noteOf(c) }));
  });
  app.post('/c/:id/tools', async (c) => {
    const connection = connectionOf(c);
    const { id } = connection;
    const { sure, ...fields } = await typedIn(c);
    const { changes, freed } = readTools(connection, { ...fields, ...(sure ? { sure } : {}) }, isUnfinished(connection));
    if (freed.length > 0) return desk.show(c, freeingSheet(base, connection, freed, fields));
    if (!connections.saveTools(id, changes, Number(fields.basedOn))) return desk.go(c, `/c/${id}/tools`, changedMeanwhile);
    return isUnfinished(connection) ? desk.go(c, `/c/${id}/agents`) : desk.go(c, `/c/${id}`, { words: 'Saved.', kind: 'good' });
  });

  app.get('/c/:id/agents', (c) => {
    const connection = connectionOf(c);
    return desk.show(c, agentsSheet(base, connection, isUnfinished(connection), desk.noteOf(c)));
  });
  app.post('/c/:id/agents', async (c) => {
    const connection = connectionOf(c);
    const { id } = connection;
    const typed = await typedIn(c);
    const isFirst = isUnfinished(connection);
    const isNobody = typed.all !== 'yes' && !PROVIDER_IDS.some((agent) => typed[`agent.${agent}`] === 'yes');
    if (isFirst && isNobody) return desk.go(c, `/c/${id}/agents`, { words: 'Choose at least one agent.' });
    if (!connections.saveAgents(id, typed)) return desk.go(c, `/c/${id}/agents`, changedMeanwhile);
    if (!isFirst) return desk.go(c, `/c/${id}`, { words: 'Saved.', kind: 'good' });
    connections.turnOn(id);
    return desk.go(c, `/c/${id}/connected`);
  });
  app.get('/c/:id/connected', (c) => desk.show(c, connectedSheet(base, connectionOf(c), devicesThatSayYes(new Repository(desk.db)).length > 0)));

  /** While all of them are paused, none is left that could. */
  const tasksPause = (id: string): string => {
    const tasks = new ScheduleStore(desk.db);
    return tasks.state().all_paused ? '' : sayTasksPause(tasks.tasks(), id);
  };
  app.post('/c/:id/off', (c) => {
    const { id, name } = connectionOf(c);
    store.lower(id, { isOn: false });
    return desk.go(c, `/c/${id}`, { words: `${name} is switched off, in every conversation. ${tasksPause(id)}`.trim(), kind: 'good' });
  });
  app.post('/c/:id/on', (c) => {
    const connection = connectionOf(c);
    if (isUnfinished(connection)) return desk.go(c, `/c/${connection.id}`);
    connections.turnOn(connection.id);
    return desk.go(c, `/c/${connection.id}`, { words: `${connection.name} is on again. Conversations use it once you switch it on there.`, kind: 'good' });
  });
  app.get('/c/:id/remove', (c) => {
    const connection = connectionOf(c);
    return desk.show(c, removeSheet(base, connection, tasksPause(connection.id)));
  });
  app.post('/c/:id/remove', async (c) => {
    const connection = connectionOf(c);
    await connections.remove(connection);
    return desk.go(c, '/', { words: `${connection.name} is removed.`, kind: 'good' });
  });
}
