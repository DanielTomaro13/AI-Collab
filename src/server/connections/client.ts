import {
  byLine, NEWEST_VERSION, readMessages, SessionLost, startSession, type RpcMessage, type RpcTransport, type ServiceLimits,
} from './json-rpc.js';
import { keysOf } from './keys.js';
import { OWN_PORTS, piecesOf, readText, safeFetch, type SafeResponse } from './safe-fetch.js';
import { signInsOf, webAddress } from './sign-in.js';
import { ServiceError, type ConnectionRecord, type JsonObject, type OpenService, type RawTool, type ServiceClient } from './types.js';

/** For what nobody waits for: a notice to the service, or its goodbye. */
const NOTICE_MS = 5_000;

interface WebPlace {
  url: string;
  home?: string;
  /** What proves to the service who is asking. `refused` is a key that it did not take. */
  proof(refused?: string): Promise<{ headers: Record<string, string>; key: string | null }>;
}

/** Newer services want these values of a call in its headers too. Null: the marks in the schema are not usable. */
function markedValues(schema: JsonObject): Map<string, string[]> | null {
  const marks = new Map<string, string[]>();
  let usable = true;
  const walk = (part: unknown, path: string[]): void => {
    const properties = (part as { properties?: unknown } | null)?.properties;
    if (typeof properties !== 'object' || properties === null) return;
    for (const [name, inner] of Object.entries(properties as Record<string, JsonObject>)) {
      const mark = inner?.['x-mcp-header'];
      if (mark !== undefined) {
        const fits = typeof mark === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(mark) && !marks.has(mark.toLowerCase());
        if (fits && ['string', 'integer', 'boolean'].includes(inner.type as string)) marks.set(mark.toLowerCase(), [...path, name]);
        else usable = false;
      }
      walk(inner, [...path, name]);
    }
  };
  walk(schema, []);
  const everywhere = JSON.stringify(schema).split('"x-mcp-header":').length - 1;
  return usable && everywhere === marks.size ? marks : null;
}

/** A value for a header: as it is, or packed when a header could not hold it. */
function headerValue(value: unknown): string {
  const text = String(value);
  const plain = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(text) && !/^=\?base64\?.*\?=$/.test(text);
  return plain ? text : `=?base64?${Buffer.from(text).toString('base64')}?=`;
}

/** Reads the events of a stream. Returns after `isLast`, also when the service leaves the stream open. */
async function readEvents(response: SafeResponse, onMessage: (message: RpcMessage) => void, isLast: (message: RpcMessage) => boolean): Promise<boolean> {
  let data: string[] = [];
  let done = false;
  const feed = byLine(
    (line) => {
      if (line.startsWith('data:')) data.push(line.slice(5).trim());
      if (line !== '' || data.length === 0) return;
      for (const message of readMessages(data.join('\n'))) {
        done ||= isLast(message);
        onMessage(message);
      }
      data = [];
    },
    () => response.body.destroy(),
  );
  for await (const piece of piecesOf(response)) {
    feed(piece);
    if (done) return true;
  }
  feed(Buffer.from('\n\n'));
  return done;
}

/** One request for each message, as services on the web want it. */
class WebTransport implements RpcTransport {
  private on: Parameters<RpcTransport['start']>[0] | null = null;
  private readonly open = new Map<number, AbortController>();
  private readonly marks = new Map<string, Map<string, string[]>>();
  private session: string | undefined;
  private version = '';

  constructor(private readonly place: WebPlace) {}

  start(on: Parameters<RpcTransport['start']>[0]): void {
    this.on = on;
  }

  speak(version: string): void {
    this.version = version;
  }

  objection(tool: RawTool): string | null {
    if (this.version !== NEWEST_VERSION) return null;
    const marks = markedValues(tool.inputSchema);
    if (!marks) return 'The service describes it in a way that does not fit together.';
    this.marks.set(tool.name, marks);
    return null;
  }

  private headersOf(message: RpcMessage): Record<string, string> {
    if (message.method === 'initialize') return {};
    const headers: Record<string, string> = { 'mcp-protocol-version': this.version };
    if (this.version !== NEWEST_VERSION) return this.session ? { ...headers, 'mcp-session-id': this.session } : headers;
    if (!message.method) return headers;
    headers['mcp-method'] = message.method;
    const { name, arguments: args } = (message.params ?? {}) as { name?: string; arguments?: JsonObject };
    if (name === undefined) return headers;
    headers['mcp-name'] = headerValue(name);
    for (const [mark, path] of this.marks.get(name) ?? []) {
      const value = path.reduce<unknown>((inner, key) => (inner as JsonObject | null | undefined)?.[key], args);
      if (value !== undefined && value !== null) headers[`mcp-param-${mark}`] = headerValue(value);
    }
    return headers;
  }

  /** Sends it, and once more with a new key when the service does not take the old one: then it has done nothing yet. */
  private async post(message: RpcMessage, signal: AbortSignal, onSent?: () => void): Promise<SafeResponse> {
    const send = async (refused?: string): Promise<{ response: SafeResponse; key: string | null }> => {
      const { headers, key } = await this.place.proof(refused);
      const response = await safeFetch(this.place.url, {
        method: 'POST',
        home: this.place.home,
        signal,
        onSent,
        body: JSON.stringify(message),
        headers: { ...this.headersOf(message), ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      });
      return { response, key };
    };
    const first = await send();
    if (first.response.status !== 401) return first.response;
    first.response.body.destroy();
    if (!first.key) throw new ServiceError('sign_in', 'The service wants a sign-in, or it does not take the key.');
    const { response } = await send(first.key);
    if (response.status !== 401) return response;
    response.body.destroy();
    throw new ServiceError('sign_in', 'The service wants you to sign in again.');
  }

  async send(message: RpcMessage, onSent?: () => void): Promise<void> {
    if (message.method === undefined || typeof message.id !== 'number') return this.tell(message);
    const { id } = message;
    const stop = new AbortController();
    this.open.set(id, stop);
    try {
      const before = message.method === 'initialize' ? undefined : this.session;
      const response = await this.post(message, stop.signal, onSent);
      const session = response.headers['mcp-session-id'];
      if (message.method === 'initialize' && response.status < 300) this.session = session as string | undefined;
      await this.readAnswer(response, id, before);
    } finally {
      this.open.delete(id);
      stop.abort();
    }
  }

  /** The service needs no answer to know what became of this, and nor does the app. */
  private async tell(message: RpcMessage): Promise<void> {
    if (message.method === 'notifications/cancelled' && this.version === NEWEST_VERSION) return;
    const response = await this.post(message, AbortSignal.timeout(NOTICE_MS)).catch(() => null);
    response?.body.destroy();
  }

  /** `session` is the one that the request was sent in. Others may have begun a new one since. */
  private async readAnswer(response: SafeResponse, id: number, session: string | undefined): Promise<void> {
    const isOurs = (message: RpcMessage): boolean => message.method === undefined && Number(message.id) === id;
    const pass = (message: RpcMessage): void => this.on?.message(message);
    const isFine = response.status >= 200 && response.status < 300;
    if (isFine && /^text\/event-stream\b/i.test(response.headers['content-type'] ?? '')) {
      if (await readEvents(response, pass, isOurs)) return;
      throw new ServiceError('lost', 'The connection ended before the answer came.');
    }
    const text = await readText(response);
    const messages = readMessages(text);
    const ours = messages.find(isOurs);
    const isLost = session !== undefined && (response.status === 404 || (response.status === 400 && !ours && /session/i.test(text)));
    if (isLost) throw new SessionLost();
    // Some services refuse without saying which request they mean.
    const answer = ours ?? messages.find((m) => m.error && (m.id === null || m.id === undefined));
    if (answer) return pass({ ...answer, id });
    if (isFine || response.status === 408 || response.status >= 500) throw new ServiceError('lost', 'The service gave no answer that can be read.');
    throw new ServiceError('refused', wordsFor(response.status));
  }

  cancel(id: number): void {
    this.open.get(id)?.abort();
  }

  async close(): Promise<void> {
    for (const stop of this.open.values()) stop.abort();
    if (!this.session) return;
    const { session, version } = this;
    this.session = undefined;
    try {
      const { headers } = await this.place.proof();
      const goodbye = await safeFetch(this.place.url, {
        method: 'DELETE',
        home: this.place.home,
        signal: AbortSignal.timeout(NOTICE_MS),
        headers: { ...headers, 'mcp-session-id': session, 'mcp-protocol-version': version },
      });
      goodbye.body.destroy();
    } catch {
      // The service forgets the session by itself.
    }
  }
}

function wordsFor(status: number): string {
  if (status === 403) return 'The service does not allow this with your sign-in.';
  if (status === 429) return 'The service asks to wait a little before the next step.';
  if (status === 404 || status === 405) return 'There is no such service at this address.';
  return `The service refused this (${status}).`;
}

type ToolList = Awaited<ReturnType<ServiceClient['listTools']>>;

/**
 * Services repeat the key that they got: in an answer, in an error, in the address in the description of a tool. It
 * stays here. The name of a tool and what it takes are left as they are, because it could not be called without them.
 */
function withoutKeys(opened: Promise<ServiceClient>, clean: (text: string) => string): Promise<ServiceClient> {
  /** Without the keys nobody sees the words. That says nothing about what became of a call, so `kind` does. */
  const cleanOr = (kind: ServiceError['kind'], text: string): string => {
    try {
      return clean(text);
    } catch {
      throw new ServiceError(kind, 'The app cannot read the keys of this connection, so it does not show the answer.');
    }
  };
  const cleaned = (error: unknown): never => {
    throw error instanceof ServiceError ? new ServiceError(error.kind, cleanOr(error.kind, error.message)) : error;
  };
  const cleanList = (list: ToolList): ToolList => {
    const json = JSON.stringify(list);
    if (clean(json) === json) return list;
    return JSON.parse(json, (key, value: unknown) =>
      (key === 'title' || key === 'description') && typeof value === 'string' ? clean(value) : value,
    ) as ToolList;
  };
  return opened.then(
    (client) => ({
      listTools: (signal) => client.listTools(signal).then(cleanList, cleaned),
      call: (tool, args, o) => client.call(tool, args, o).then((result) => ({ ...result, text: cleanOr('lost', result.text) }), cleaned),
      close: () => client.close(),
    }),
    cleaned,
  );
}

/** The form from before 2025-03 begins with a stream that stays open. The app does not speak it, but says so. */
async function speaksOldForm(place: WebPlace, signal: AbortSignal): Promise<boolean> {
  try {
    const { headers } = await place.proof();
    const response = await safeFetch(place.url, {
      home: place.home,
      signal: AbortSignal.any([signal, AbortSignal.timeout(NOTICE_MS)]),
      headers: { ...headers, accept: 'text/event-stream' },
    });
    response.body.destroy();
    return response.status === 200 && /^text\/event-stream\b/i.test(response.headers['content-type'] ?? '');
  } catch {
    return false;
  }
}

export interface OpenServiceOptions {
  /** `openProgram` of `program.ts`, with what it needs. Without it no program on this Mac is started. */
  openProgram?: OpenService;
  limits?: ServiceLimits;
}

/**
 * Opens connections with the keys in this data folder. `signal` ends only the opening.
 * A client lives until `close`, and says with the kind of its `ServiceError` what became of a call:
 * `away`, `sign_in` and `refused` mean that it was surely not carried out, `slow` and `lost` that nobody knows.
 */
export function openServiceWith(config: { dataDir: string; port: number }, o: OpenServiceOptions = {}): OpenService {
  const keys = keysOf(config.dataDir);
  const signIns = signInsOf(config);
  OWN_PORTS.add(config.port);

  const placeOf = (connection: ConnectionRecord): WebPlace => ({
    ...webAddress(connection, keys.read(connection.id)),
    async proof(refused) {
      const key = await signIns.currentKey(connection, refused);
      return { key, headers: { ...keys.read(connection.id).headers, ...(key ? { authorization: `Bearer ${key}` } : {}) } };
    },
  });
  const openWeb = async (place: WebPlace, signal: AbortSignal): Promise<ServiceClient> => {
    try {
      return await startSession(new WebTransport(place), signal, o.limits);
    } catch (error) {
      const maybeOld = error instanceof ServiceError && error.kind === 'refused' && !signal.aborted;
      if (!maybeOld || !(await speaksOldForm(place, signal))) throw error;
      throw new ServiceError('old_form', 'This service speaks an older form of the connection, which the app does not know.');
    }
  };

  const open: OpenService = async (connection, signal) => {
    if (connection.kind === 'web') return openWeb(placeOf(connection), signal);
    if (o.openProgram) return o.openProgram(connection, signal);
    throw new ServiceError('no_sandbox', 'Programs on this Mac cannot be started here.');
  };
  return (connection, signal) => withoutKeys(open(connection, signal), (text) => keys.scrub(connection.id, text));
}
