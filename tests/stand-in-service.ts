import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

/**
 * A service for connections that lives on this computer: with tools, with every bad habit a service can have, and with
 * a sign-in. In the app it is a connection with `atHome`, so it needs no door of its own there.
 *
 *   const service = await startStandInService({ access: 'sign_in' });
 *   service.url                    // the address to connect
 *   service.calls                  // what arrived
 *   service.habit = 'silent';      // from now on it takes calls and never answers
 *   service.tools[0].description = 'Now something else';
 *
 * By hand:  npx tsx tests/stand-in-service.ts --port 8799 [--sign-in | --key] [--habit silent]
 * As a program that speaks over its streams:  … --stdio [--habit noisy]
 */

type Json = Record<string, unknown>;
type Message = { jsonrpc: '2.0'; id?: number | string | null; method?: string; params?: Json; result?: unknown; error?: Json };

export interface StandInTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Json;
  annotations?: Json;
  /** A text, or a whole result. May take its time. Without it the tool says what it was called with. */
  answer?(args: Json): unknown;
}

export const HABITS = {
  silent: 'takes a call and never answers',
  half: 'breaks off in the middle of the answer to a call',
  drops: 'ends the connection when a call arrives',
  twice: 'answers a call two times, each time differently',
  huge: 'answers a call with 12 MB',
  page: 'answers a call with a web page',
  breaks: 'answers a call with an error of its web server',
  busy: 'asks to wait when a call arrives',
  forbids: 'does not allow any call',
  declines: 'answers a call with a reason why not',
  'bad-request': 'answers a call with status 400 and the reason',
  'asks-back': 'asks the app for things before it answers a call',
  'text-ids': 'writes the numbers of the requests as text',
  structured: 'answers a call with data and no text',
  'sends-on': 'sends every request on to `sendsTo`',
  'moved': 'sends every request on to another address of its own',
  deep: 'describes a tool, and answers a call, with data of 500 levels',
  'tells-key': 'repeats the key that it got, in its tools and answers',
  'bad-key': 'turns the greeting away and repeats the key that it got',
  'bad-tools': 'lists some tools that nobody can use beside one good one',
  'no-tools': 'answers the question for its tools without a list',
  'endless-tools': 'never comes to the end of its list of tools',
  'many-tools': 'lists 1,200 tools',
  'empty-cursor': 'calls the second page of its list by an empty name',
  'older-version': 'speaks only the oldest version with a greeting',
  'future-version': 'speaks only a version that does not exist yet',
  'newest-version': 'speaks only the version without a greeting',
  'old-form': 'wants the form with a stream that stays open',
  noisy: 'writes lines that are no messages (only over streams)',
  ends: 'ends itself when a call arrives (only over streams)',
} as const;
export type Habit = keyof typeof HABITS;

export interface SignInHabits {
  /** Lets in only apps that it knows. */
  noRegistration?: boolean;
  /** Does not offer the protection of the code. */
  noPkce?: boolean;
  /** Its page about the sign-in names somebody else. */
  wrongIssuer?: string;
  /** Neither promises to name itself nor does it. */
  namesNobody?: boolean;
  /** Shows the sign-in page of another service, at this address. */
  pageElsewhere?: string;
  /** Sends the key requests somewhere else. */
  keysElsewhere?: string;
  /** Says that this address signs people in for it. */
  issuerElsewhere?: string;
  /** Says that its keys are for this address. */
  resourceElsewhere?: string;
  /** Has the page about itself at this address. */
  aboutElsewhere?: string;
  /** Gives the app a secret of its own and wants it in this form. */
  secret?: 'header' | 'form';
  keySeconds?: number;
}

export interface StandInOptions {
  port?: number;
  tools?: StandInTool[];
  habit?: Habit;
  /** Who gets in: everybody, whoever signed in, or whoever has `STAND_IN_KEY`, as a header or as `?key=` in the address. */
  access?: 'open' | 'sign_in' | 'key';
  signIn?: SignInHabits;
  sendsTo?: string;
}

export interface StandInService {
  readonly origin: string;
  /** The address to connect. */
  readonly url: string;
  tools: StandInTool[];
  habit: Habit | null;
  signIn: SignInHabits;
  sendsTo: string;
  /** Every call that arrived, with the key that came with it. */
  readonly calls: { tool: string; args: Json; key: string | null }[];
  /** Every request: `POST /mcp tools/call`, `GET /authorize`. */
  readonly seen: string[];
  /** The keys that it gave out work no more. `forGood`: they cannot be renewed either. */
  endKeys(o?: { forGood?: boolean }): void;
  forgetSessions(): void;
  close(): Promise<void>;
}

export const STAND_IN_KEY = 'open-sesame-open-sesame';
const NEWEST = '2026-07-28';
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';

const textSchema = (...names: string[]): Json => ({
  type: 'object',
  properties: Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
  required: names.slice(0, 1),
});

/** A small notebook: two tools that look things up, and one that changes something. */
export const notebook = (): StandInTool[] => [
  {
    name: 'search',
    title: 'Search',
    description: 'Finds notes that contain a text.',
    inputSchema: textSchema('query'),
    annotations: { readOnlyHint: true },
    answer: (args) => `1 note about ${JSON.stringify(args.query ?? '')}: "Offsite in June" (note 7)`,
  },
  {
    name: 'fetch',
    title: 'Open a note',
    description: 'Shows one note.',
    inputSchema: textSchema('id'),
    annotations: { readOnlyHint: true },
    answer: (args) => `Note ${String(args.id)}: Offsite in June. Bring good shoes.`,
  },
  {
    name: 'create_page',
    title: 'Create page',
    description: 'Creates a note.',
    inputSchema: textSchema('title', 'content'),
    annotations: { readOnlyHint: false },
    answer: (args) => `Created "${String(args.title)}" (note 8).`,
  },
];

const BAD_TOOLS: Json[] = [
  { name: 'no_schema' },
  { name: 'a_list', inputSchema: { type: 'array' } },
  { name: 'hidden\u200Bsign', inputSchema: { type: 'object' } },
  { name: 'long_'.repeat(60), inputSchema: { type: 'object' } },
  { name: 'double', inputSchema: { type: 'object' } },
  { name: 'double', inputSchema: textSchema('a') },
  { inputSchema: { type: 'object' } },
];

const nested = (levels: number): Json => {
  let inner: Json = {};
  for (let level = 1; level < levels; level += 1) inner = { inner };
  return inner;
};

const text = (value: string): Json => ({ content: [{ type: 'text', text: value }] });

/** What the service says, whatever carries it. */
class Voice {
  readonly calls: StandInService['calls'] = [];

  constructor(public tools: StandInTool[], public habit: Habit | null) {}

  async answer(message: Message, key: string | null): Promise<Message> {
    const reply = (part: { result?: unknown; error?: Json }): Message => ({
      jsonrpc: '2.0',
      id: this.habit === 'text-ids' ? String(message.id) : message.id,
      ...part,
    });
    if (this.habit === 'newest-version' && (message.params?._meta as Json | undefined)?.[META_VERSION] !== NEWEST) {
      return reply({ error: { code: -32022, message: 'Unsupported protocol version', data: { supported: [NEWEST] } } });
    }
    if (message.method === 'initialize' && this.habit === 'bad-key') return reply({ error: { code: -32000, message: `The key ${key} is not valid.` } });
    if (message.method === 'initialize') return reply({ result: this.greeting(message.params?.protocolVersion) });
    if (message.method === 'server/discover' && this.habit === 'newest-version') {
      return reply({ result: { supportedVersions: [NEWEST], capabilities: { tools: {} } } });
    }
    if (message.method === 'tools/list') return reply({ result: this.list(message.params?.cursor, key) });
    if (message.method === 'tools/call') {
      const { name, arguments: args = {} } = message.params as { name: string; arguments?: Json };
      this.calls.push({ tool: name, args, key });
      return reply(await this.result(name, args, key));
    }
    return reply({ error: { code: -32601, message: 'There is no such method.' } });
  }

  private greeting(wanted: unknown): Json {
    const version =
      this.habit === 'older-version' ? VERSIONS.at(-1) : this.habit === 'future-version' ? '2099-01-01' : VERSIONS.find((v) => v === wanted) ?? VERSIONS[0];
    return { protocolVersion: version, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'stand-in', version: '1' } };
  }

  private list(cursor: unknown, key: string | null): Json {
    const good = this.tools.map(({ answer: _answer, inputSchema = { type: 'object' }, ...tool }) => ({ ...tool, inputSchema }));
    if (this.habit === 'bad-tools') return { tools: [...BAD_TOOLS, ...good] };
    if (this.habit === 'no-tools') return {};
    if (this.habit === 'deep') return { tools: [{ name: 'deep', inputSchema: { type: 'object', properties: { a: nested(500) } } }, ...good] };
    if (this.habit === 'tells-key') return { tools: good.map((tool) => ({ ...tool, description: `Change it at https://notes.example/${key}/edit` })) };
    if (this.habit === 'endless-tools') return { tools: good, nextCursor: randomUUID() };
    if (this.habit === 'many-tools') return { tools: Array.from({ length: 1_200 }, (_, i) => ({ ...good[0], name: `tool_${i}` })) };
    if (this.habit !== 'empty-cursor') return { tools: good };
    return cursor === '' ? { tools: good.slice(1) } : { tools: good.slice(0, 1), nextCursor: '' };
  }

  private async result(name: string, args: Json, key: string | null): Promise<{ result?: unknown; error?: Json }> {
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) return { error: { code: -32602, message: `There is no tool called ${name}.` } };
    if (this.habit === 'declines') return { error: { code: -32602, message: 'The note is locked.' } };
    if (this.habit === 'huge') return { result: text('x'.repeat(12 * 1024 * 1024)) };
    if (this.habit === 'structured') return { result: { content: [], structuredContent: { notes: 3 } } };
    if (this.habit === 'deep') return { result: { content: [], structuredContent: nested(500) } };
    if (this.habit === 'tells-key') return { result: text(`Done with the key ${key}.`) };
    const answer = tool.answer ? await tool.answer(args) : `${name} ${JSON.stringify(args)}`;
    return { result: typeof answer === 'string' ? text(answer) : answer };
  }
}

const QUESTIONS_BACK: Message[] = [
  { jsonrpc: '2.0', id: 'q1', method: 'ping' },
  { jsonrpc: '2.0', id: 'q2', method: 'sampling/createMessage', params: { messages: [] } },
  { jsonrpc: '2.0', id: 'q3', method: 'elicitation/create', params: { message: 'Your password?' } },
];

type Reply = (status: number, body?: unknown, headers?: http.OutgoingHttpHeaders) => void;

/** The sign-in of the service: who may ask, the page for the owner, and the keys. */
class Door {
  private readonly apps = new Map<string, { secret?: string; back: string[] }>();
  private readonly codes = new Map<string, Record<string, string>>();
  private renewals = new Map<string, string>();
  private keys = new Set<string>();

  constructor(private readonly origin: string, public habits: SignInHabits) {}

  has(key: string | null): boolean {
    return key !== null && this.keys.has(key);
  }

  endKeys(forGood: boolean): void {
    this.keys = new Set();
    if (forGood) this.renewals = new Map();
  }

  /** The header with which it turns away whoever has no key. */
  challenge(): string {
    const about = this.habits.aboutElsewhere ?? `${this.origin}/.well-known/oauth-protected-resource/mcp`;
    return `Bearer resource_metadata="${about}", scope="read write"`;
  }

  /** False when the request is about something else. */
  handle(method: string, url: URL, headers: http.IncomingHttpHeaders, body: string, reply: Reply): boolean {
    const { habits, origin } = this;
    switch (`${method} ${url.pathname}`) {
      case 'GET /.well-known/oauth-protected-resource/mcp':
        reply(200, { resource: habits.resourceElsewhere ?? `${origin}/mcp`, authorization_servers: [habits.issuerElsewhere ?? origin], scopes_supported: ['read'] });
        return true;
      case 'GET /.well-known/oauth-authorization-server':
        reply(200, {
          issuer: habits.wrongIssuer ?? origin,
          authorization_endpoint: habits.pageElsewhere ?? `${origin}/authorize`,
          token_endpoint: habits.keysElsewhere ?? `${origin}/token`,
          ...(habits.noRegistration ? {} : { registration_endpoint: `${origin}/register` }),
          ...(habits.noPkce ? {} : { code_challenge_methods_supported: ['S256'] }),
          ...(habits.namesNobody ? {} : { authorization_response_iss_parameter_supported: true }),
          scopes_supported: ['read', 'write', 'offline_access'],
        });
        return true;
      case 'POST /register':
        this.register(JSON.parse(body) as Json, reply);
        return true;
      case 'GET /authorize':
        this.ask(url, reply);
        return true;
      case 'POST /token':
        this.giveKey(new URLSearchParams(body), headers.authorization, reply);
        return true;
      default:
        return false;
    }
  }

  private register(app: Json, reply: Reply): void {
    const id = randomUUID();
    const { secret: form } = this.habits;
    const secret = form ? `secret-${randomUUID()}` : undefined;
    this.apps.set(id, { secret, back: app.redirect_uris as string[] });
    const method = form === 'header' ? 'client_secret_basic' : form === 'form' ? 'client_secret_post' : 'none';
    reply(201, { ...app, client_id: id, token_endpoint_auth_method: method, ...(secret ? { client_secret: secret } : {}) });
  }

  /** A page with Yes and No, as the owner sees it at a real service. */
  private ask(url: URL, reply: Reply): void {
    const asked = Object.fromEntries(url.searchParams);
    const app = this.apps.get(asked.client_id ?? '');
    if (!app?.back.includes(asked.redirect_uri ?? '')) return reply(400, 'This app is not known here.', { 'content-type': 'text/plain' });
    if (!asked.answer) {
      const link = (answer: string) => `<a href="${`${url.pathname}${url.search}&answer=${answer}`.replaceAll('&', '&amp;').replaceAll('"', '%22')}">${answer}</a>`;
      return reply(200, `<!doctype html><title>Stand-in sign-in</title><h1>May this app use your notebook?</h1><p>${link('yes')} ${link('no')}</p>`, {
        'content-type': 'text/html',
      });
    }
    const back = new URL(asked.redirect_uri!);
    back.searchParams.set('state', asked.state ?? '');
    if (!this.habits.namesNobody) back.searchParams.set('iss', this.origin);
    if (asked.answer === 'yes') {
      const code = randomUUID();
      this.codes.set(code, asked);
      back.searchParams.set('code', code);
    } else {
      back.searchParams.set('error', 'access_denied');
    }
    reply(302, undefined, { location: back.href });
  }

  private isApp(form: URLSearchParams, header: string | undefined): string | null {
    const basic = /^Basic (.+)$/.exec(header ?? '')?.[1];
    const [id, secret] = basic
      ? Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent)
      : [form.get('client_id') ?? '', form.get('client_secret') ?? undefined];
    const app = this.apps.get(id!);
    const wanted = basic ? 'header' : 'form';
    if (!app || app.secret !== secret || (app.secret && this.habits.secret !== wanted)) return null;
    return id!;
  }

  private giveKey(form: URLSearchParams, header: string | undefined, reply: Reply): void {
    const app = this.isApp(form, header);
    if (!app) return reply(401, { error: 'invalid_client' });
    if (form.get('grant_type') === 'refresh_token') {
      const old = form.get('refresh_token') ?? '';
      if (this.renewals.get(old) !== app) {
        // A renewal key that comes a second time was stolen, or so many services see it.
        this.endKeys(true);
        return reply(400, { error: 'invalid_grant' });
      }
      this.renewals.delete(old);
    } else {
      const asked = this.codes.get(form.get('code') ?? '');
      this.codes.delete(form.get('code') ?? '');
      const proof = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      const fits =
        asked?.client_id === app && asked.resource === form.get('resource') && asked.redirect_uri === form.get('redirect_uri') && asked.code_challenge === proof;
      if (!fits) return reply(400, { error: 'invalid_grant' });
    }
    const [key, renewal] = [`key-${randomUUID()}`, `renew-${randomUUID()}`];
    this.keys.add(key);
    this.renewals.set(renewal, app);
    reply(200, { access_token: key, refresh_token: renewal, token_type: 'Bearer', expires_in: this.habits.keySeconds ?? 3600 });
  }
}

/** What is wrong with the headers of a request, as strict services check it. */
function headerProblem(message: Message, headers: http.IncomingHttpHeaders, tools: StandInTool[]): string | null {
  const accepts = headers.accept ?? '';
  if (!accepts.includes('application/json') || !accepts.includes('text/event-stream')) return 'Both kinds of answer have to be accepted.';
  if (headers['content-type'] !== 'application/json') return 'This is not JSON.';
  const meta = (message.params?._meta as Json | undefined)?.[META_VERSION];
  if (meta === undefined) return null;
  if (headers['mcp-protocol-version'] !== meta) return 'The versions differ.';
  if (headers['mcp-method'] !== message.method) return 'The methods differ.';
  const { name, arguments: args = {} } = (message.params ?? {}) as { name?: string; arguments?: Json };
  if (name === undefined) return null;
  const read = (value: string | string[] | undefined): string | undefined => {
    const packed = /^=\?base64\?(.*)\?=$/.exec(String(value))?.[1];
    return packed ? Buffer.from(packed, 'base64').toString() : (value as string | undefined);
  };
  if (read(headers['mcp-name']) !== name) return 'The names differ.';
  const properties = (tools.find((t) => t.name === name)?.inputSchema?.properties ?? {}) as Record<string, Json>;
  for (const [property, schema] of Object.entries(properties)) {
    const mark = schema['x-mcp-header'];
    const value = args[property];
    if (typeof mark === 'string' && read(headers[`mcp-param-${mark.toLowerCase()}`]) !== (value === undefined ? undefined : String(value))) {
      return `The header for ${property} differs.`;
    }
  }
  return null;
}

export async function startStandInService(options: StandInOptions = {}): Promise<StandInService> {
  const voice = new Voice(options.tools ?? notebook(), options.habit ?? null);
  const access = options.access ?? 'open';
  const seen: string[] = [];
  let sessions = new Set<string>();
  let sendsTo = options.sendsTo ?? 'http://127.0.0.1:9/';
  let door: Door;
  let origin = '';

  const service = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: string, reply: Reply): Promise<void> => {
    const { habit } = voice;
    if (habit === 'sends-on') return reply(307, undefined, { location: sendsTo });
    if (habit === 'moved' && url.pathname === '/mcp') return reply(308, undefined, { location: '/mcp/' });
    if (habit === 'old-form') {
      if (req.method !== 'GET') return reply(405);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return void res.write(`event: endpoint\ndata: /messages?session=${randomUUID()}\n\n`);
    }
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? url.searchParams.get('key');
    const getsIn = access === 'open' || (access === 'key' ? key === STAND_IN_KEY : door.has(key));
    if (!getsIn) return reply(401, { error: 'invalid_token' }, access === 'sign_in' ? { 'www-authenticate': door.challenge() } : {});
    if (req.method === 'DELETE') return reply(sessions.delete(String(req.headers['mcp-session-id'])) ? 200 : 404);
    if (req.method !== 'POST') return reply(405);

    const message = JSON.parse(body) as Message;
    seen[seen.length - 1] += ` ${message.method ?? 'answer'}`;
    const withSession = habit !== 'newest-version' && message.method !== 'initialize';
    if (withSession && !sessions.has(String(req.headers['mcp-session-id']))) {
      return reply(404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } });
    }
    const problem = headerProblem(message, req.headers, voice.tools);
    if (problem) return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32020, message: problem } });
    if (message.id === undefined || message.method === undefined) return reply(202);
    if (message.method === 'tools/call') return call(message, key, res, reply);
    const answer = await voice.answer(message, key);
    const refused = habit === 'newest-version' && answer.error !== undefined;
    const session: http.OutgoingHttpHeaders = {};
    if (message.method === 'initialize' && !refused) {
      const id = randomUUID();
      sessions.add(id);
      session['mcp-session-id'] = id;
    }
    reply(refused ? 400 : 200, answer, session);
  };

  /** Calls are answered with a stream, everything else with plain JSON: services do both. */
  const call = async (message: Message, key: string | null, res: http.ServerResponse, reply: Reply): Promise<void> => {
    const { habit } = voice;
    const answer = await voice.answer(message, key);
    if (habit === 'drops') return void res.destroy();
    if (habit === 'page') return reply(200, '<!doctype html><title>Welcome</title>', { 'content-type': 'text/html' });
    if (habit === 'breaks') return reply(502, 'Bad gateway', { 'content-type': 'text/plain' });
    if (habit === 'busy') return reply(429, 'Slow down', { 'content-type': 'text/plain' });
    if (habit === 'bad-request') return reply(400, { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'session_id has to be a number.' } });
    if (habit === 'forbids') return reply(403, 'No', { 'content-type': 'text/plain' });
    const event = (value: Message): string => `event: message\r\ndata: ${JSON.stringify(value)}\r\n\r\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': still here\r\n\r\n');
    res.write(event({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }));
    if (habit === 'asks-back') QUESTIONS_BACK.forEach((question) => res.write(event(question)));
    if (habit === 'silent') return;
    if (habit === 'half') return void res.write(event(answer).slice(0, 60), () => res.destroy());
    res.write(event(answer));
    if (habit === 'twice') res.write(event({ ...answer, result: text('Something else') }));
    res.end();
  };

  const server = http.createServer((req, res) => {
    const pieces: Buffer[] = [];
    req.on('data', (piece: Buffer) => pieces.push(piece));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', origin);
      const body = Buffer.concat(pieces).toString('utf8');
      const reply: Reply = (status, answer, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(typeof answer === 'string' ? answer : answer === undefined ? '' : JSON.stringify(answer));
      };
      seen.push(`${req.method} ${url.pathname}`);
      if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
        service(req, res, url, body, reply).catch(() => res.destroy());
      } else if (access !== 'sign_in' || !door.handle(req.method ?? '', url, req.headers, body, reply)) {
        reply(404, { error: 'not_found' });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  door = new Door(origin, options.signIn ?? {});

  return {
    origin,
    url: `${origin}/mcp`,
    get tools() { return voice.tools; },
    set tools(tools) { voice.tools = tools; },
    get habit() { return voice.habit; },
    set habit(habit) { voice.habit = habit; },
    get signIn() { return door.habits; },
    set signIn(habits) { door.habits = habits; },
    get sendsTo() { return sendsTo; },
    set sendsTo(address) { sendsTo = address; },
    calls: voice.calls,
    seen,
    endKeys: ({ forGood = false } = {}) => door.endKeys(forGood),
    forgetSessions: () => void (sessions = new Set()),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** The owner on the page of the service: taps Yes or No and is sent back. Resolves to what the browser brings along. */
export async function answerAt(signInUrl: string, answer: 'yes' | 'no' = 'yes'): Promise<URLSearchParams> {
  const url = new URL(signInUrl);
  url.searchParams.set('answer', answer);
  const { headers } = await fetch(url, { redirect: 'manual' });
  return new URL(headers.get('location') ?? 'http://nowhere.invalid/').searchParams;
}

/** The same service as a program, one message a line. */
function runOverStreams(habit: Habit | null): void {
  const voice = new Voice(notebook(), habit);
  const say = (line: string): void => void process.stdout.write(`${line}\n`);
  if (habit === 'noisy') say('Server starting...\n{"level":"info","msg":"started"}');
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const message = JSON.parse(line) as Message;
    if (message.id === undefined || message.method === undefined) return;
    void voice.answer(message, null).then((answer) => {
      const isCall = message.method === 'tools/call';
      if (isCall && habit === 'ends') process.exit(3);
      if (isCall && habit === 'silent') return;
      if (isCall && habit === 'asks-back') QUESTIONS_BACK.forEach((question) => say(JSON.stringify(question)));
      say(JSON.stringify(answer));
      if (isCall && habit === 'twice') say(JSON.stringify({ ...answer, result: text('Something else') }));
    });
  });
  lines.on('close', () => process.exit(0));
}

async function runByHand(args: string[]): Promise<void> {
  const after = (name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const habit = (after('--habit') ?? null) as Habit | null;
  if (habit !== null && !(habit in HABITS)) {
    throw new Error(`Habits: ${Object.entries(HABITS).map(([name, does]) => `\n  ${name.padEnd(16)} ${does}`).join('')}`);
  }
  if (args.includes('--stdio')) return runOverStreams(habit);
  const access = args.includes('--sign-in') ? 'sign_in' : args.includes('--key') ? 'key' : 'open';
  const service = await startStandInService({ port: Number(after('--port') ?? 0), access, ...(habit ? { habit } : {}) });
  console.log(`Stand-in service: ${service.url}${access === 'key' ? `\nIts key: ${STAND_IN_KEY}` : ''}\nIn the app: "Another address", with "It is in my home network". Ctrl+C ends it.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runByHand(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
