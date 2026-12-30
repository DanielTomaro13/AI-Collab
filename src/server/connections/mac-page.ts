import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve, type ServerType } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ToolRule } from '../../shared/connections.js';
import { KNOWN_SERVICES } from '../../shared/known-services.js';
import { PROVIDER_IDS } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { splitAddress } from './address.js';
import { openServiceWith } from './client.js';
import { Desk, PageError, typedIn, wordsOf, type Giving } from './mac-page-desk.js';
import { sheet } from './mac-page-frame.js';
import type { Outcome } from './mac-page-jobs.js';
import {
  addressSheet, agentsSheet, back, chooseSheet, connectedSheet, connectionSheet, freeingSheet, keySheet, newKeysSheet, removeSheet, saySheet,
  signInAgainSheet, signInSheet, startSheet, toolsSheet, waitSheet, type Field, type Note, type SignInFacts, type Typed,
} from './mac-page-views.js';
import { endProgram, openProgram, stopPrograms } from './program.js';
import { checkAddress, MAC_PAGE_PORT, OWN_PORTS } from './safe-fetch.js';
import { signInsOf, wantsKeyInstead } from './sign-in.js';
import { removeConnection, Widen } from './store-widen.js';
import { plainText } from './tools.js';
import { ServiceError, type ConnectionKeys, type ConnectionRecord, type ConnectionTool, type OpenService, type ToolChange, type ToolList } from './types.js';

export interface MacPage {
  /** Works until the page ends. Whoever has it can change what the agents may use. */
  url: string;
  /** Leads to `url` once, for the browser: what a program is started with can be read by others on this Mac. */
  once: string;
  /** Resolves when the owner is done or the page was not used for a while. */
  ended: Promise<void>;
  close(): Promise<void>;
}

export interface MacPageDeps {
  config: AppConfig;
  db: DbClient;
  /** Only tests take another one. */
  port?: number;
  idleMs?: number;
}

const HOST = '127.0.0.1';
const IDLE_MS = 30 * 60_000;
/** Nobody who ends the page waits longer for work that does not listen. */
const STOP_MS = 2_000;
const MAX_FORM_BYTES = 2 * 1024 * 1024;
const RULES: readonly string[] = ['off', 'ask', 'free'] satisfies ToolRule[];
/** The app sets these itself, or they belong to the way a request travels. */
const CLOSED_HEADER = /^(?:host|content-.*|accept.*|connection|transfer-encoding|user-agent|cookie|mcp-.*|origin|referer|te|upgrade|proxy-.*)$/i;

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const random = (): string => randomBytes(32).toString('base64url');
const isUnfinished = ({ problem }: ConnectionRecord): boolean => problem?.kind === 'not_finished';

function isSame(given: string, wanted: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(wanted)];
  return a.length === b.length && timingSafeEqual(a, b);
}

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

/** Everything that changes connections, for all parts of the page. */
class ConnectionDesk implements Giving {
  private readonly widen: Widen;
  private readonly signIns;
  private readonly openService: OpenService;
  /** Where the owner goes to sign in, for each connection for which that has begun. */
  private readonly ways = new Map<string, SignInFacts>();
  private readonly begun = new Map<string, string>();

  constructor(private readonly desk: Desk, private readonly backTo: string) {
    const { config, db, keys } = desk;
    const programs = { config, db, bootId: random(), keys };
    this.widen = new Widen(db);
    this.signIns = signInsOf(config);
    this.openService = openServiceWith(config, { openProgram: (connection, signal) => openProgram(connection, signal, programs) });
  }

  allow(callId: string, digest: string, answer: 'once' | 'always'): 'taken' | 'already' | 'over' | 'other' {
    return this.widen.allow(callId, digest, answer, 'your Mac');
  }

  async connect(...[next, keys, o]: Parameters<Giving['connect']>): Promise<Outcome> {
    const { store } = this.desk;
    // Whoever begins once more goes on with what was not finished.
    const begun = next.service ? store.list().find((one) => one.service === next.service && isUnfinished(one)) : undefined;
    const connection = begun ?? this.widen.add({ ...next, slug: next.name, name: this.freeName(next.name) });
    try {
      if (Object.keys(keys).length > 0) this.desk.keys.write(connection.id, keys);
      await o.prepare?.(connection);
      return await this.reach(connection, o.signal);
    } catch (error) {
      await removeConnection(connection, this.desk);
      return o.otherwise(wordsOf(error));
    }
  }

  private freeName(wish: string): string {
    const base = plainText(wish, 50).trim();
    if (!base) throw new PageError('Give it a name.');
    const taken = new Set(this.desk.store.list().map(({ name }) => name.toLowerCase()));
    for (let n = 1; ; n += 1) {
      const name = n === 1 ? base : `${base} ${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
  }

  /** Asks the service for its tools. Leads to them, or to what is missing before. */
  async reach(connection: ConnectionRecord, signal: AbortSignal): Promise<Outcome> {
    const { store } = this.desk;
    const { id, kind, name } = connection;
    let list: ToolList;
    try {
      list = await this.toolsOf(connection, signal);
    } catch (error) {
      if (error instanceof ServiceError) store.setProblem(id, error.kind === 'slow' || error.kind === 'lost' ? 'away' : error.kind);
      if (error instanceof ServiceError && error.kind === 'sign_in' && kind === 'web') return this.askToSignIn(connection, error.message);
      throw error;
    }
    store.setProblem(id, null);
    const now = store.takeNews(id, list);
    if (!now) throw new PageError('This connection was removed.');
    if (isUnfinished(now) || now.tools.some((tool) => tool.news)) return { to: `/c/${id}/tools` };
    return { to: this.desk.pathWith(`/c/${id}`, { words: `${name} is as you know it.`, good: true }) };
  }

  private async toolsOf(connection: ConnectionRecord, signal: AbortSignal): Promise<ToolList> {
    const client = await this.openService(connection, signal);
    try {
      return await client.listTools(signal);
    } finally {
      await client.close();
    }
  }

  private async askToSignIn(connection: ConnectionRecord, why: string): Promise<Outcome> {
    const { id, service } = connection;
    const { headers, url } = this.desk.keys.read(id);
    const hasKey = headers !== undefined || url !== undefined || KNOWN_SERVICES.find(({ key }) => key === service)?.how === 'key';
    if (hasKey) return { to: this.desk.pathWith(`/c/${id}/key`, { words: headers ? 'The service did not take this key.' : why }) };
    return this.beginSignIn(connection);
  }

  async beginSignIn(connection: ConnectionRecord): Promise<Outcome> {
    const { id } = connection;
    try {
      const { state, ...way } = await this.signIns.beginSignIn(connection, this.backTo);
      this.begun.set(state, id);
      this.ways.set(id, way);
      return { to: `/c/${id}/sign-in` };
    } catch (error) {
      if (!wantsKeyInstead(error)) throw error;
      return { to: this.desk.pathWith(`/c/${id}/key`, { words: `${wordsOf(error)} If it gave you a key, enter it here.` }) };
    }
  }

  /** Where the owner signs in, once it was asked for. */
  wayTo(id: string): SignInFacts | undefined {
    return this.ways.get(id);
  }

  /** The connection for which this sign-in was begun here. Each one counts once. */
  takeBegun(state: string): string | undefined {
    const id = this.begun.get(state);
    this.begun.delete(state);
    if (id) this.ways.delete(id);
    return id;
  }

  async finishSignIn(id: string, params: URLSearchParams, signal: AbortSignal): Promise<Outcome> {
    const isThere = (connectionId: string): boolean => this.desk.store.get(connectionId) !== undefined;
    try {
      await this.signIns.finishSignIn(params, isThere);
    } catch (error) {
      return { to: this.desk.pathWith(isThere(id) ? `/c/${id}/sign-in` : '/', { words: wordsOf(error) }) };
    }
    return this.reachOrSay(id, signal);
  }

  /** Like `reach`, for a connection that stays when it fails. */
  async reachOrSay(id: string, signal: AbortSignal, to = `/c/${id}`): Promise<Outcome> {
    try {
      return await this.reach(this.known(id), signal);
    } catch (error) {
      return { to: this.desk.pathWith(this.desk.store.get(id) ? to : '/', { words: wordsOf(error) }) };
    }
  }

  known(id: string): ConnectionRecord {
    const connection = this.desk.store.get(id);
    if (!connection) throw new PageError('This connection is not there any more.');
    return connection;
  }

  /** The new keys stay only when the service takes them: a slip of the hand does not end what worked. */
  async changeKeys(connection: ConnectionRecord, next: ConnectionKeys, signal: AbortSignal): Promise<Outcome> {
    const { id, kind } = connection;
    const { keys, db } = this.desk;
    const before = keys.read(id);
    keys.write(id, next);
    if (kind === 'program') await endProgram(id, db);
    try {
      const outcome = await this.reach(connection, signal);
      if (!('to' in outcome) || !outcome.to.startsWith(`/c/${id}/key`)) return outcome;
      keys.write(id, before);
      return outcome;
    } catch (error) {
      return { to: this.desk.pathWith(`/c/${id}/key`, { words: wordsOf(error) }) };
    }
  }

  saveTools(id: string, changes: ToolChange[], basedOn: number): boolean {
    return this.widen.saveTools(id, changes, basedOn) === 'saved';
  }

  saveAgents(id: string, typed: Typed): boolean {
    const agents = PROVIDER_IDS.filter((agent) => typed.all === 'yes' || typed[`agent.${agent}`] === 'yes');
    return this.widen.setAgents(id, agents, Number(typed.basedOn)) === 'saved';
  }

  turnOn(id: string): void {
    this.widen.turnOn(id);
  }

  remove(connection: ConnectionRecord): Promise<void> {
    return removeConnection(connection, this.desk);
  }
}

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

function connectionRoutes(app: Hono, desk: Desk, connections: ConnectionDesk): void {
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

  const accessOf = ({ id, kind, target, service, problem }: ConnectionRecord): 'sign_in' | 'key' | 'none' => {
    if ('variables' in target) return target.variables.length > 0 ? 'key' : 'none';
    const { signIn, headers, url } = desk.keys.read(id);
    const how = KNOWN_SERVICES.find(({ key }) => key === service)?.how;
    if (headers || url || target.restInKeys || how === 'key') return 'key';
    return signIn || how === 'sign_in' || problem?.kind === 'sign_in' || kind !== 'web' ? 'sign_in' : 'none';
  };

  app.get('/c/:id', (c) => {
    const connection = connectionOf(c);
    return desk.show(c, connectionSheet(base, connection, { access: accessOf(connection), note: desk.noteOf(c) }));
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
    return desk.work(c, `Asking ${connection.name} where to sign in`, 'This takes a few seconds.', () =>
      connections.beginSignIn(connection).catch((error: unknown) => ({ to: desk.pathWith(`/c/${connection.id}/sign-in`, { words: wordsOf(error) }) })),
    );
  });

  const programKeys = (names: string[]): Field[] => names.map((name) => ({ name: `variable.${name}`, label: name, type: 'password', required: true }));
  app.get('/c/:id/key', (c) => {
    const connection = connectionOf(c);
    const { id, name, target, service } = connection;
    const note = desk.noteOf(c);
    if ('variables' in target) return desk.show(c, newKeysSheet(base, connection, programKeys(target.variables), note));
    if (target.restInKeys) {
      const whole: Field = { name: 'address', label: 'The whole address, with the key in it', type: 'password', required: true, hint: `It begins with ${target.url}.` };
      return desk.show(c, newKeysSheet(base, connection, [whole], note));
    }
    const help = KNOWN_SERVICES.find(({ key }) => key === service)?.keyHelp;
    return desk.show(c, keySheet({
      name, help, note, action: `${base}/c/${id}/key`, back: back(base, `/c/${id}`, name), goesTo: new URL(target.url).host, mayName: !help, isFirst: isUnfinished(connection),
    }));
  });
  const newKeys = ({ target, service }: ConnectionRecord, typed: Typed): ConnectionKeys => {
    if ('variables' in target) return { variables: Object.fromEntries(target.variables.map((name) => [name, cleanKey(typed[`variable.${name}`] ?? '')])) };
    if (target.restInKeys) {
      const address = cleanKey(typed.address ?? '');
      if (!URL.canParse(address) || new URL(address).origin !== target.url) throw new PageError(`The address has to begin with ${target.url}.`);
      return { url: address };
    }
    const help = KNOWN_SERVICES.find(({ key }) => key === service)?.keyHelp;
    return { headers: help ? { [help.header]: `${help.prefix ?? ''}${cleanKey(typed.key ?? '', help.prefix)}` } : keyHeader(typed) };
  };
  app.post('/c/:id/key', async (c) => {
    const connection = connectionOf(c);
    let next: ConnectionKeys;
    try {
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
    return isUnfinished(connection) ? desk.go(c, `/c/${id}/agents`) : desk.go(c, `/c/${id}`, { words: 'Saved.', good: true });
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
    if (!isFirst) return desk.go(c, `/c/${id}`, { words: 'Saved.', good: true });
    connections.turnOn(id);
    return desk.go(c, `/c/${id}/connected`);
  });
  app.get('/c/:id/connected', (c) => desk.show(c, connectedSheet(base, connectionOf(c))));

  app.post('/c/:id/off', (c) => {
    const { id, name } = connectionOf(c);
    store.lower(id, { isOn: false });
    return desk.go(c, `/c/${id}`, { words: `${name} is switched off, in every conversation.`, good: true });
  });
  app.post('/c/:id/on', (c) => {
    const connection = connectionOf(c);
    if (isUnfinished(connection)) return desk.go(c, `/c/${connection.id}`);
    connections.turnOn(connection.id);
    return desk.go(c, `/c/${connection.id}`, { words: `${connection.name} is on again. Conversations use it once you switch it on there.`, good: true });
  });
  app.get('/c/:id/remove', (c) => desk.show(c, removeSheet(base, connectionOf(c))));
  app.post('/c/:id/remove', async (c) => {
    const connection = connectionOf(c);
    await connections.remove(connection);
    return desk.go(c, '/', { words: `${connection.name} is removed.`, good: true });
  });
}

/** The pages behind the random part of the address. */
function insideRoutes(desk: Desk, connections: ConnectionDesk, end: () => void): Hono {
  const app = new Hono();
  connectionRoutes(app, desk, connections);

  app.get('/wait/:job', (c) => {
    const job = desk.jobs.get(c.req.param('job'));
    if (!job) return desk.go(c, '/');
    if (!job.outcome) return desk.show(c, waitSheet(desk.base, job));
    return 'to' in job.outcome ? desk.go(c, job.outcome.to) : desk.show(c, job.outcome.show);
  });
  app.post('/wait/:job/stop', (c) => {
    desk.jobs.get(c.req.param('job'))?.stop();
    return desk.go(c, `/wait/${c.req.param('job')}`);
  });
  app.post('/close', (c) => {
    // After the answer has left.
    setTimeout(end, 200);
    return desk.show(c, saySheet('This page is closed', 'What you chose counts from now on. To open the page again, run “npm run connections” in the Terminal.'));
  });
  return app;
}

function pageApp(desk: Desk, connections: ConnectionDesk, o: { host: string; once: string; onUse(): void; end(): void }): Hono {
  const app = new Hono({ strict: false });
  const origin = `http://${o.host}`;
  let isOpened = false;

  app.use(async (c, next) => {
    for (const [name, value] of Object.entries(HEADERS)) c.header(name, value);
    if (c.req.header('host') !== o.host) return c.text('This page is only for this Mac.', 403);
    const [, first = ''] = c.req.path.split('/');
    if (first !== 'back' && first !== 'open' && !isSame(`/${first}`, desk.base)) return c.text('There is nothing here.', 404);
    if (c.req.method !== 'GET' && (c.req.method !== 'POST' || c.req.header('origin') !== origin)) {
      return c.text('This did not come from the page itself.', 403);
    }
    o.onUse();
    return next();
  });
  app.use(bodyLimit({ maxSize: MAX_FORM_BYTES, onError: (c) => c.text('This is too much text.', 413) }));

  app.get('/open/:once', (c) => {
    if (isOpened || !isSame(c.req.param('once'), o.once)) return c.text('There is nothing here.', 404);
    isOpened = true;
    return desk.go(c, '/');
  });

  // Whoever comes without a sign-in that was begun here does not learn the address of the page.
  app.get('/back', (c) => {
    const params = new URL(c.req.url).searchParams;
    const id = connections.takeBegun(params.get('state') ?? '');
    if (!id) return desk.show(c, saySheet('This sign-in is over', 'Go back to the page “Connections” and begin once more.'), 400);
    return desk.work(c, 'Finishing the sign-in', 'This takes a few seconds.', (signal) => connections.finishSignIn(id, params, signal));
  });

  app.route(desk.base, insideRoutes(desk, connections, o.end));
  app.notFound((c) => c.text('There is nothing here.', 404));
  app.onError((error, c) => {
    if (error instanceof PageError) return desk.go(c, '/', { words: error.message });
    return c.html(sheet(saySheet('Something went wrong', wordsOf(error))), 500);
  });
  return app;
}

function listen(answer: (request: Request) => Response | Promise<Response>, port: number): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: answer, hostname: HOST, port }, () => resolve(server));
    server.once('error', (error: NodeJS.ErrnoException) => {
      const isTaken = error.code === 'EADDRINUSE';
      reject(isTaken ? new Error(`Another program uses port ${port}, or this page is open in another Terminal window. Close it and try again.`) : error);
    });
  });
}

/** The page on this Mac on which the owner connects services, chooses their tools and takes them away again. */
export async function openMacPage({ config, db, port = MAC_PAGE_PORT, idleMs = IDLE_MS }: MacPageDeps): Promise<MacPage> {
  const [secret, once] = [random(), random()];
  // Its address is known only once it listens, and nobody asks for anything before that.
  let app: Hono | null = null;
  const server = await listen((request) => app?.fetch(request) ?? new Response(null, { status: 503 }), port);
  const host = `${HOST}:${(server.address() as AddressInfo).port}`;
  OWN_PORTS.add((server.address() as AddressInfo).port);

  const desk = new Desk(config, db, `/${secret}`);
  const connections = new ConnectionDesk(desk, `http://${host}/back`);
  let lastUse = Date.now();
  let sayEnded = (): void => {};
  const ended = new Promise<void>((resolve) => (sayEnded = resolve));

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      clearInterval(clock);
      await Promise.race([desk.jobs.stopAll(), sleep(STOP_MS, undefined, { ref: false })]);
      await stopPrograms();
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      sayEnded();
    })());
  const clock = setInterval(() => {
    if (!desk.jobs.isBusy && Date.now() - lastUse > idleMs) void close();
  }, Math.min(30_000, idleMs));
  clock.unref();

  app = pageApp(desk, connections, { host, once, onUse: () => (lastUse = Date.now()), end: () => void close() });
  return { url: `http://${host}/${secret}/`, once: `http://${host}/open/${once}`, ended, close };
}
