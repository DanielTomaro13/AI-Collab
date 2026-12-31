import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve, type ServerType } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { KNOWN_SERVICES } from '../../shared/known-services.js';
import { MACHINES_COMMAND } from '../../shared/machines.js';
import { PROVIDER_IDS } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { Repository } from '../db/repo.js';
import { createLibrary, type Library } from '../library/index.js';
import { aiRoutes, type AiPageOptions } from '../linked/mac-page-ais.js';
import { createLogger } from '../logger.js';
import { workspaceRoutes, type WorkspacePageOptions } from '../machines/mac-page-workspaces.js';
import { openServiceWith } from './client.js';
import { connectionRoutes } from './mac-page-connections.js';
import { Desk, orStopped, PageError, STOPPED, wordsOf, type Giving } from './mac-page-desk.js';
import { AGAIN, sheet } from './mac-page-frame.js';
import type { Outcome } from './mac-page-jobs.js';
import { programRoutes, type ProgramSteps } from './mac-page-programs.js';
import { questionRoutes } from './mac-page-questions.js';
import { skillRoutes } from './mac-page-skills.js';
import { saySheet, waitSheet, type SignInFacts, type Typed } from './mac-page-views.js';
import { endProgram, openProgram, stopPrograms } from './program.js';
import { MAC_PAGE_PORT, OWN_PORTS } from './safe-fetch.js';
import { signInsOf, wantsKeyInstead } from './sign-in.js';
import { removeConnection, Widen } from './store-widen.js';
import { plainText } from './tools.js';
import { ServiceError, type ConnectionKeys, type ConnectionRecord, type OpenService, type ToolChange, type ToolList } from './types.js';
import { isUnfinished } from './words.js';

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
  /** What it opens with: the connections, the AIs that are linked, or the workspaces. */
  start?: PageStart;
  /** Only tests set these. */
  port?: number;
  idleMs?: number;
  home?: string;
  isAppRunning?: PageOptions['isAppRunning'];
  programs?: PageOptions['programs'];
  linksAt?: string;
  ais?: AiPageOptions;
  workspaces?: WorkspacePageOptions;
}

type PageStart = '/' | '/ais' | '/workspaces';
const COMMANDS: Record<PageStart, string> = { '/': 'npm run connections', '/ais': 'npm run ais', '/workspaces': MACHINES_COMMAND };

const HOST = '127.0.0.1';
const IDLE_MS = 30 * 60_000;
/** Nobody who ends the page waits longer for work that does not listen. */
const STOP_MS = 2_000;
/** Loaded files are deleted meanwhile, and a workspace that was only tried is switched off. */
const TIDY_MS = 30_000;
const MAX_FORM_BYTES = 2 * 1024 * 1024;
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const random = (): string => randomBytes(32).toString('base64url');

function isSame(given: string, wanted: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(wanted)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Which file lies there now. It is another one after an older backup was restored. */
const fileAt = (place: string): bigint | undefined => fs.statSync(place, { bigint: true, throwIfNoEntry: false })?.ino;

/** Everything that changes connections, for all parts of the page. */
export class ConnectionDesk implements Giving {
  private readonly widen: Widen;
  private readonly signIns;
  private readonly openService: OpenService;
  /** Where the owner goes to sign in, for each connection for which that has begun. */
  private readonly ways = new Map<string, SignInFacts>();
  private readonly begun = new Map<string, string>();

  constructor(private readonly desk: Desk, private readonly backTo: string, start = openProgram) {
    const { config, db, keys } = desk;
    const programs = { config, db, bootId: random(), keys };
    this.widen = new Widen(db);
    this.signIns = signInsOf(config);
    this.openService = openServiceWith(config, { openProgram: (connection, signal) => start(connection, signal, programs) });
  }

  allow(callId: string, digest: string, answer: 'once' | 'always'): 'taken' | 'already' | 'over' | 'other' {
    return this.widen.allow(callId, digest, answer, 'your Mac');
  }

  async connect(...[next, keys, o]: Parameters<Giving['connect']>): Promise<Outcome> {
    const { store } = this.desk;
    // Whoever begins once more goes on with what was not finished.
    const begun = store.list().find((one) => isUnfinished(one) && (next.service ? one.service === next.service : this.isSameAddress(one, next, keys)));
    const connection = begun ?? this.widen.add({ ...next, slug: next.name, name: this.freeName(next.name) });
    try {
      if (Object.keys(keys).length > 0) this.desk.keys.write(connection.id, keys);
      await o.prepare?.(connection);
      return await this.reach(connection, o.signal);
    } catch (error) {
      if (!begun) await removeConnection(connection, this.desk);
      return o.otherwise(o.signal.aborted ? STOPPED : wordsOf(error));
    }
  }

  /** Also what comes of pressing [Connect] twice. */
  private isSameAddress(one: ConnectionRecord, { name, target }: Pick<ConnectionRecord, 'name' | 'target'>, { url }: ConnectionKeys): boolean {
    return 'url' in target && one.name === name && JSON.stringify(one.target) === JSON.stringify(target) && this.desk.keys.read(one.id).url === url;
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
      // That says nothing about the service.
      if (signal.aborted) throw new PageError(STOPPED);
      if (error instanceof ServiceError) store.setProblem(id, error.kind === 'slow' || error.kind === 'lost' ? 'away' : error.kind);
      if (error instanceof ServiceError && error.kind === 'sign_in' && kind === 'web') return this.askToSignIn(connection, error.message, signal);
      throw error;
    }
    store.setProblem(id, null);
    const now = store.takeNews(id, list);
    if (!now) throw new PageError('This connection was removed.');
    if (isUnfinished(now) || now.tools.some((tool) => tool.news)) return { to: `/c/${id}/tools` };
    return { to: this.desk.pathWith(`/c/${id}`, { words: `${name} is as you know it.`, kind: 'good' }) };
  }

  private async toolsOf(connection: ConnectionRecord, signal: AbortSignal): Promise<ToolList> {
    const client = await this.openService(connection, signal);
    try {
      return await client.listTools(signal);
    } finally {
      await client.close();
    }
  }

  private async askToSignIn(connection: ConnectionRecord, why: string, signal: AbortSignal): Promise<Outcome> {
    const { id, service } = connection;
    const { headers, url } = this.desk.keys.read(id);
    if (headers) return { to: this.desk.pathWith(`/c/${id}/key`, { words: 'The service did not take this key.' }) };
    if (KNOWN_SERVICES.find(({ key }) => key === service)?.how === 'key') return { to: `/c/${id}/key` };
    // What stands in the address may be a key, or only a choice such as a project.
    return this.beginSignIn(connection, signal, url ? why : undefined);
  }

  /** `why`: what is said when nobody can sign in there. */
  async beginSignIn(connection: ConnectionRecord, signal: AbortSignal, why?: string): Promise<Outcome> {
    const { id } = connection;
    try {
      const { state, ...way } = await orStopped(this.signIns.beginSignIn(connection, this.backTo), signal);
      this.begun.set(state, id);
      this.ways.set(id, way);
      return { to: `/c/${id}/sign-in` };
    } catch (error) {
      if (!wantsKeyInstead(error)) throw error;
      return { to: this.desk.pathWith(`/c/${id}/key`, { words: why ?? `${wordsOf(error)} If it gave you a key, enter it here.` }) };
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
    const use = async (some: ConnectionKeys): Promise<void> => {
      // Removed meanwhile, on another page.
      if (!this.desk.store.get(id)) return;
      keys.write(id, some);
      if (kind === 'program') await endProgram(id, db);
    };
    await use(next);
    let outcome: Outcome;
    try {
      outcome = await this.reach(connection, signal);
      if ('to' in outcome && !outcome.to.startsWith(`/c/${id}/key`)) return outcome;
    } catch (error) {
      outcome = { to: this.desk.pathWith(`/c/${id}/key`, { words: wordsOf(error) }) };
    }
    await use(before);
    return outcome;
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

interface PageOptions {
  host: string;
  once: string;
  onUse(): void;
  /** Nobody has done anything here for so long that the page ends. */
  isUnused(): boolean;
  /** A backup was restored, and this page still works with the data that it replaced. */
  isReplaced(): boolean;
  end(): void;
  /** The folder of the owner, for what other apps keep there. */
  home: string;
  isAppRunning?: () => Promise<boolean>;
  programs?: ProgramSteps & { openProgram: typeof openProgram };
  /** Where skills and roles go. */
  library: Library;
  /** An address on this Mac that stands in for the internet, for links to skills. */
  linksAt?: string;
  start: PageStart;
  ais?: AiPageOptions;
  workspaces?: WorkspacePageOptions;
}

type Close = (c: Context, why: string) => Response | Promise<Response>;

/** The pages behind the random part of the address. */
function insideRoutes(desk: Desk, connections: ConnectionDesk, o: PageOptions, close: Close): Hono {
  const app = new Hono();
  connectionRoutes(app, desk, connections);
  programRoutes(app, desk, connections, o.home, o.programs);
  skillRoutes(app, desk, connections, o.library, { home: o.linksAt });
  questionRoutes(app, desk, connections, o.isAppRunning);
  const isAppRunning = o.isAppRunning ? { isAppRunning: o.isAppRunning } : {};
  aiRoutes(app, desk, { ...isAppRunning, ...o.ais });
  workspaceRoutes(app, desk, { ...isAppRunning, ...o.workspaces });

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
  app.get('/shown/:id', (c) => desk.showAgain(c, c.req.param('id')));
  app.post('/close', (c) => close(c, 'What you chose counts from now on.'));
  return app;
}

function pageApp(desk: Desk, connections: ConnectionDesk, o: PageOptions): Hono {
  const app = new Hono({ strict: false });
  const origin = `http://${o.host}`;
  let isOpened = false;
  const close: Close = (c, why) => {
    // After the answer has left.
    setTimeout(o.end, 200);
    return c.html(sheet(saySheet('This page is closed', `${why} To open the page again, run “${COMMANDS[o.start]}” in the Terminal.`)));
  };

  app.use(async (c, next) => {
    for (const [name, value] of Object.entries(HEADERS)) c.header(name, value);
    if (c.req.header('host') !== o.host) return c.text('This page is only for this Mac.', 403);
    const [, first = ''] = c.req.path.split('/');
    if (first !== 'back' && first !== 'open' && !isSame(`/${first}`, desk.base)) return c.text('There is nothing here.', 404);
    if (c.req.method !== 'GET' && (c.req.method !== 'POST' || c.req.header('origin') !== origin)) {
      return c.text('This did not come from the page itself.', 403);
    }
    if (o.isReplaced()) return close(c, 'Meanwhile a backup was restored, and this page still showed what was there before.');
    if (c.req.query(AGAIN) === undefined) o.onUse();
    else if (o.isUnused()) return close(c, 'Nobody used it for a while.');
    return next();
  });
  app.use(bodyLimit({ maxSize: MAX_FORM_BYTES, onError: (c) => c.text('This is too much text.', 413) }));

  app.get('/open/:once', (c) => {
    if (isOpened || !isSame(c.req.param('once'), o.once)) return c.text('There is nothing here.', 404);
    isOpened = true;
    return desk.go(c, o.start);
  });

  // Whoever comes without a sign-in that was begun here does not learn the address of the page.
  app.get('/back', (c) => {
    const params = new URL(c.req.url).searchParams;
    const id = connections.takeBegun(params.get('state') ?? '');
    if (!id) return desk.show(c, saySheet('This sign-in is over', 'Go back to the page “Connections” and begin once more.'), 400);
    return desk.work(c, 'Finishing the sign-in', 'This takes a few seconds.', (signal) => connections.finishSignIn(id, params, signal));
  });

  app.route(desk.base, insideRoutes(desk, connections, o, close));
  app.notFound((c) => c.text('There is nothing here.', 404));
  app.onError((error, c) => {
    const part = (['/ais', '/workspaces'] as const).find((at) => c.req.path.startsWith(desk.base + at)) ?? '/';
    if (error instanceof PageError) return desk.go(c, part, { words: error.message });
    return c.html(sheet(saySheet('Something went wrong', wordsOf(error))), 500);
  });
  return app;
}

function listen(answer: (request: Request) => Response | Promise<Response>, port: number): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: answer, hostname: HOST, port }, () => resolve(server));
    server.once('error', (error: NodeJS.ErrnoException) => {
      const isTaken = error.code === 'EADDRINUSE';
      const words = `Another program uses port ${port}, or this page is open in another Terminal window.`;
      reject(isTaken ? new Error(`${words} Connections, other AIs and workspaces are on one page, so use the one that is open, or close it and try again.`) : error);
    });
  });
}

/** The page on this Mac on which the owner connects services, chooses their tools, links other AIs, sets up workspaces and takes all of it away again. */
export async function openMacPage({ config, db, start = '/', port = MAC_PAGE_PORT, idleMs = IDLE_MS, home = os.homedir(), ...o }: MacPageDeps): Promise<MacPage> {
  const [secret, once] = [random(), random()];
  // Its address is known only once it listens, and nobody asks for anything before that.
  let app: Hono | null = null;
  const server = await listen((request) => app?.fetch(request) ?? new Response(null, { status: 503 }), port);
  const host = `${HOST}:${(server.address() as AddressInfo).port}`;
  OWN_PORTS.add((server.address() as AddressInfo).port);

  const desk = new Desk(config, db, `/${secret}`);
  const connections = new ConnectionDesk(desk, `http://${host}/back`, o.programs?.openProgram);
  let lastUse = Date.now();
  let sayEnded = (): void => {};
  const ended = new Promise<void>((resolve) => (sayEnded = resolve));

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      clearInterval(clock);
      await Promise.race([desk.jobs.stopAll(), sleep(desk.jobs.hasToTidyUp ? TIDY_MS : STOP_MS, undefined, { ref: false })]);
      await stopPrograms();
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      sayEnded();
    })());
  const isUnused = (): boolean => !desk.jobs.isBusy && Date.now() - lastUse > idleMs;
  const file = fileAt(db.dbPath);
  const isReplaced = (): boolean => fileAt(db.dbPath) !== file;
  const clock = setInterval(() => {
    if (isUnused()) void close();
  }, Math.min(30_000, idleMs));
  clock.unref();

  const logger = createLogger('warn', undefined, { stdoutWriter: (line) => process.stderr.write(line) });
  const library = createLibrary({ config, repo: new Repository(db), logger });
  app = pageApp(desk, connections, { library, host, once, onUse: () => (lastUse = Date.now()), isUnused, isReplaced, end: () => void close(), home, start, ...o });
  return { url: `http://${host}/${secret}${start}`, once: `http://${host}/open/${once}`, ended, close };
}
