import type { Readable, Writable } from 'node:stream';
import { ServiceError, type JsonObject, type RawTool, type ServiceClient } from './types.js';

/** The form of the protocol without sessions, and the older ones that begin with `initialize`. */
export const NEWEST_VERSION = '2026-07-28';
const SESSION_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META = 'io.modelcontextprotocol/';
const APP = { name: 'AI-Collab', version: '1' };

export const MAX_ANSWER_BYTES = 10 * 1024 * 1024;
const MAX_TOOLS = 1_000;
const MAX_PAGES = 50;
const MAX_WORDS = 2_000;
/** A service may ask back. More than this many questions are not answered any more. */
const MAX_QUESTIONS_BACK = 100;

export const SERVICE_LIMITS = { connectMs: 30_000, listMs: 60_000, callMs: 120_000 };
export type ServiceLimits = typeof SERVICE_LIMITS;

export interface RpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: JsonObject;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

/** The way to one service: over the web (`client.ts`), or to a program on this Mac (`overStreams`). */
export interface RpcTransport {
  start(on: { message(message: RpcMessage): void; closed(why: ServiceError): void }): void;
  /** `onSent` is called when the other side may have read the message, and not before. */
  send(message: RpcMessage, onSent?: () => void): Promise<void>;
  /** Nobody waits for the answer to this request any more. */
  cancel?(id: number): void;
  /** The version that both sides use from now on. */
  speak?(version: string): void;
  /** Why a tool cannot be called this way, or null. */
  objection?(tool: RawTool): string | null;
  close(): Promise<void>;
}

/** The service no longer knows this session. What was sent has surely not been carried out. */
export class SessionLost extends ServiceError {
  constructor() {
    super('away', 'The service does not know this connection any more.');
  }
}

/** The service understood the request and answered that it does not do it. */
class Declined extends Error {}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const words = (value: unknown): string => (typeof value === 'string' ? value : '').slice(0, MAX_WORDS);

/** Every message in a piece of JSON. Text that is none, such as a line of a log, is passed over. */
export function readMessages(json: string): RpcMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((m): m is RpcMessage => isObject(m) && m.jsonrpc === '2.0');
}

/** Cuts a stream of bytes into lines, also empty ones. A line that is too long ends it. */
export function byLine(onLine: (line: string) => void, onTooLong: () => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  let size = 0;
  let over = false;
  const add = (part: Buffer): void => {
    size += part.length;
    if (size > MAX_ANSWER_BYTES) {
      over = true;
      parts = [];
      onTooLong();
    } else {
      parts.push(part);
    }
  };
  return (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1 && !over; end = chunk.indexOf(10, start)) {
      add(chunk.subarray(start, end));
      start = end + 1;
      const line = Buffer.concat(parts).toString('utf8').trim();
      parts = [];
      size = 0;
      if (!over) onLine(line);
    }
    if (!over) add(chunk.subarray(start));
  };
}

/**
 * A program that is already running, one message a line. `toProgram` is its stdin, `fromProgram` its stdout.
 * `end` stops it. When its output ends, every open request fails.
 */
export function overStreams(o: { toProgram: Writable; fromProgram: Readable; end(): Promise<void> }): RpcTransport {
  let closed: ServiceError | null = null;
  return {
    start(on) {
      const close = (why: string): void => {
        if (closed) return;
        closed = new ServiceError('away', why);
        on.closed(closed);
      };
      o.fromProgram.on('data', byLine(
        (line) => readMessages(line).forEach(on.message),
        () => {
          close('The program sent too much at once.');
          void o.end();
        },
      ));
      o.fromProgram.on('close', () => close('The program ended.'));
      o.fromProgram.on('error', () => close('The program ended.'));
      o.toProgram.on('error', () => close('The program ended.'));
    },
    async send(message, onSent) {
      if (closed) throw closed;
      onSent?.();
      o.toProgram.write(`${JSON.stringify(message)}\n`);
    },
    close: () => o.end(),
  };
}

/** What came back as text. Agents get nothing but text. */
function asText(result: JsonObject): string {
  const parts = Array.isArray(result.content) ? result.content.filter(isObject) : [];
  const texts = parts.map((part) => {
    if (part.type === 'text') return typeof part.text === 'string' ? part.text : '';
    if (part.type === 'image') return '[A picture was left out]';
    if (part.type === 'audio') return '[A sound was left out]';
    if (part.type === 'resource_link') return [part.title ?? part.name, part.uri].filter((v) => typeof v === 'string').join(': ');
    const inside = isObject(part.resource) ? part.resource : {};
    return typeof inside.text === 'string' ? inside.text : '[A file was left out]';
  });
  if (texts.length > 0) return texts.join('\n');
  const other = result.structuredContent ?? result.toolResult;
  return other === undefined ? '' : typeof other === 'string' ? other : JSON.stringify(other, null, 2);
}

/** Signs that nobody sees, such as those that turn the direction of writing. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function problemOf(tool: JsonObject): string | null {
  if (typeof tool.name !== 'string' || !tool.name) return 'It has no name.';
  if (tool.name.length > 200) return 'Its name is too long.';
  if (UNSEEN.test(tool.name)) return 'Its name has signs in it that cannot be seen.';
  const schema = tool.inputSchema;
  if (!isObject(schema)) return 'It does not say what it needs.';
  if (schema.type !== undefined && schema.type !== 'object') return 'What it needs is described in a form that agents cannot use.';
  return null;
}

function toRawTool(tool: JsonObject): RawTool {
  const hints = isObject(tool.annotations) ? tool.annotations : null;
  const title = typeof tool.title === 'string' ? tool.title : hints?.title;
  return {
    name: tool.name as string,
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema as JsonObject,
    ...(hints
      ? {
          annotations: {
            ...(typeof hints.readOnlyHint === 'boolean' ? { readOnlyHint: hints.readOnlyHint } : {}),
            ...(typeof hints.destructiveHint === 'boolean' ? { destructiveHint: hints.destructiveHint } : {}),
          },
        }
      : {}),
  };
}

interface Waiting {
  answer(result: JsonObject): void;
  fail(why: Error): void;
}

class ServiceSession implements ServiceClient {
  private readonly waiting = new Map<number, Waiting>();
  private lastId = 0;
  private questionsBack = 0;
  private version = SESSION_VERSIONS[0]!;
  /** The tools as this client listed them last. */
  private listed = new Map<string, string>();
  private ended = false;

  constructor(
    private readonly transport: RpcTransport,
    private readonly limits: ServiceLimits,
  ) {
    transport.start({ message: (m) => this.receive(m), closed: (why) => this.closed(why) });
  }

  private receive(message: RpcMessage): void {
    if (message.method !== undefined) {
      if (message.id !== undefined && message.id !== null) this.answerBack(message);
      return;
    }
    const waiting = this.waiting.get(Number(message.id));
    if (!waiting) return;
    if (message.error) waiting.fail(new Declined(words(message.error.message) || 'The service gave no reason.'));
    else waiting.answer(isObject(message.result) ? message.result : {});
  }

  /** Services may ask the app for a model, a form or a list of folders. None of that exists here. */
  private answerBack(question: RpcMessage): void {
    if ((this.questionsBack += 1) > MAX_QUESTIONS_BACK) return;
    const answer = question.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'This is not possible here.' } };
    this.transport.send({ jsonrpc: '2.0', id: question.id!, ...answer }).catch(() => {});
  }

  private closed(why: ServiceError): void {
    for (const waiting of [...this.waiting.values()]) waiting.fail(why);
  }

  /** One request and its answer. What it fails with says whether the service may have carried it out. */
  private ask(method: string, params: JsonObject, o: { signal: AbortSignal; limitMs: number; onSent?(): void }): Promise<JsonObject> {
    const id = (this.lastId += 1);
    let sent = false;
    return new Promise((resolve, reject) => {
      const stop = (kind: 'slow' | 'lost', why: string): void => {
        this.transport.cancel?.(id);
        const params = { requestId: id };
        if (sent) this.transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params }).catch(() => {});
        fail(new ServiceError(sent ? kind : 'away', why));
      };
      const aborted = (): void => stop('lost', 'The call was stopped.');
      const timer = setTimeout(() => stop('slow', 'The service took too long to answer.'), o.limitMs);
      const over = (): void => {
        clearTimeout(timer);
        o.signal.removeEventListener('abort', aborted);
        this.waiting.delete(id);
      };
      const fail = (why: Error): void => {
        over();
        const broke = why instanceof ServiceError && why.kind === 'away' && !(why instanceof SessionLost) && sent;
        reject(broke ? new ServiceError('lost', 'The connection ended before the answer came.') : why);
      };
      if (o.signal.aborted || this.ended) return aborted();
      o.signal.addEventListener('abort', aborted, { once: true });
      this.waiting.set(id, {
        fail,
        answer: (result) => {
          over();
          resolve(result);
        },
      });
      const message: RpcMessage = { jsonrpc: '2.0', id, method, params: this.version === NEWEST_VERSION ? withMeta(params) : params };
      this.transport
        .send(message, () => {
          if (!sent) o.onSent?.();
          sent = true;
        })
        .catch(fail);
    });
  }

  async begin(signal: AbortSignal): Promise<void> {
    const o = { signal, limitMs: this.limits.connectMs };
    this.speak(SESSION_VERSIONS[0]!);
    let greeting: JsonObject;
    try {
      const hello = { protocolVersion: this.version, capabilities: {}, clientInfo: APP };
      greeting = await this.ask('initialize', hello, o);
    } catch (error) {
      const refused = error instanceof Declined || (error instanceof ServiceError && error.kind === 'refused');
      if (!refused) throw asAway(error);
      if (await this.speaksNewest(o)) return;
      throw error instanceof Declined ? new ServiceError('refused', error.message) : error;
    }
    if (typeof greeting.protocolVersion !== 'string' || !SESSION_VERSIONS.includes(greeting.protocolVersion)) {
      throw new ServiceError('old_form', 'The service uses a form of the connection that this app does not know.');
    }
    this.speak(greeting.protocolVersion);
    await this.transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  /** Services without sessions refuse `initialize`. This is how they present themselves. */
  private async speaksNewest(o: { signal: AbortSignal; limitMs: number }): Promise<boolean> {
    this.speak(NEWEST_VERSION);
    const about = await this.ask('server/discover', {}, o).catch(() => null);
    return Array.isArray(about?.supportedVersions) && about.supportedVersions.includes(NEWEST_VERSION);
  }

  private speak(version: string): void {
    this.version = version;
    this.transport.speak?.(version);
  }

  async listTools(signal: AbortSignal): Promise<{ tools: RawTool[]; unusable: { name: string; why: string }[] }> {
    const until = Date.now() + this.limits.listMs;
    const found: JsonObject[] = [];
    const cursors = new Set<unknown>();
    let cursor: unknown;
    do {
      const limitMs = Math.max(1, Math.min(this.limits.connectMs, until - Date.now()));
      const page = await this.ask('tools/list', cursor === undefined ? {} : { cursor }, { signal, limitMs }).catch(asAwayRejection);
      if (Array.isArray(page.tools)) found.push(...page.tools.filter(isObject));
      cursors.add(cursor);
      cursor = page.nextCursor ?? undefined;
      const more = cursor !== undefined && !cursors.has(cursor);
      if (found.length > MAX_TOOLS || (more && cursors.size >= MAX_PAGES)) {
        throw new ServiceError('refused', `The service has more than ${MAX_TOOLS} tools.`);
      }
    } while (cursor !== undefined && !cursors.has(cursor));
    return this.sort(found);
  }

  /** One bad tool never hides the others. */
  private sort(found: JsonObject[]): { tools: RawTool[]; unusable: { name: string; why: string }[] } {
    const byName = new Map<string, JsonObject[]>();
    for (const tool of found) {
      const name = typeof tool.name === 'string' ? tool.name : '';
      byName.set(name, [...(byName.get(name) ?? []), tool]);
    }
    const tools: RawTool[] = [];
    const unusable: { name: string; why: string }[] = [];
    for (const [name, same] of byName) {
      const [first, ...others] = same.map((tool) => JSON.stringify(tool));
      const tool = same[0]!;
      const why = problemOf(tool) ?? (others.some((o) => o !== first) ? 'The service has two tools with this name.' : null);
      const raw = why ? null : toRawTool(tool);
      const objection = why ?? this.transport.objection?.(raw!) ?? null;
      if (objection) unusable.push({ name: name.slice(0, 200), why: objection });
      else tools.push(raw!);
    }
    this.listed = new Map(tools.map((tool) => [tool.name, JSON.stringify(tool)]));
    return { tools, unusable };
  }

  /** Fails with `away` or `sign_in` only when the service has surely not carried the call out. */
  async call(tool: string, args: JsonObject, o: { signal: AbortSignal; onSent(): void }): Promise<{ text: string; isError: boolean }> {
    let sent = false;
    const onSent = (): void => {
      if (!sent) o.onSent();
      sent = true;
    };
    const send = (): Promise<JsonObject> =>
      this.ask('tools/call', { name: tool, arguments: args }, { signal: o.signal, limitMs: this.limits.callMs, onSent });
    try {
      const result = await send().catch(async (error: unknown) => {
        if (!(error instanceof ServiceError) || error.kind !== 'away' || o.signal.aborted) throw error;
        if (error instanceof SessionLost) await this.beginAgain(tool, o.signal);
        return send();
      });
      return this.readResult(result);
    } catch (error) {
      if (error instanceof Declined) return { text: error.message, isError: true };
      throw error;
    }
  }

  /** In a new session the service may offer something else under the same name. Then nothing is sent. */
  private async beginAgain(tool: string, signal: AbortSignal): Promise<void> {
    const before = this.listed.get(tool);
    await this.begin(signal);
    await this.listTools(signal);
    if (before === undefined || this.listed.get(tool) !== before) {
      throw new ServiceError('away', 'The service began anew, and this tool is not the same any more.');
    }
  }

  private readResult(result: JsonObject): { text: string; isError: boolean } {
    if (result.resultType !== undefined && result.resultType !== 'complete') {
      return { text: 'The service asked for something that this app cannot give it.', isError: true };
    }
    return { text: asText(result), isError: result.isError === true };
  }

  async close(): Promise<void> {
    this.ended = true;
    await this.transport.close();
    this.closed(new ServiceError('away', 'The connection was closed.'));
  }
}

const withMeta = (params: JsonObject): JsonObject => ({
  ...params,
  _meta: { [`${META}protocolVersion`]: NEWEST_VERSION, [`${META}clientInfo`]: APP, [`${META}clientCapabilities`]: {} },
});

/** While a connection opens or tools are listed, nothing can have been carried out: every such end is `away`. */
function asAway(error: unknown): Error {
  if (error instanceof Declined) return new ServiceError('refused', error.message);
  if (error instanceof ServiceError && (error.kind === 'slow' || error.kind === 'lost')) return new ServiceError('away', error.message);
  return error as Error;
}
const asAwayRejection = (error: unknown): never => {
  throw asAway(error);
};

/**
 * Greets the service and agrees on a form of the protocol. `signal` ends only the opening; `close` ends the client.
 * When it fails, the transport is closed as well.
 */
export async function startSession(transport: RpcTransport, signal: AbortSignal, limits: ServiceLimits = SERVICE_LIMITS): Promise<ServiceClient> {
  const session = new ServiceSession(transport, limits);
  try {
    await session.begin(signal);
    return session;
  } catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
}
