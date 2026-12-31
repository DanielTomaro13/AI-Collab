import type { Readable, Writable } from 'node:stream';
import { hasHidden } from '../changes/lines.js';
import { ServiceError, type JsonObject, type RawTool, type ServiceClient } from './types.js';

/** The form of the protocol without sessions, and the older ones that begin with `initialize`. */
export const NEWEST_VERSION = '2026-07-28';
const SESSION_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META = 'io.modelcontextprotocol/';
export const APP_NAME = 'AI-Collab';
const APP = { name: APP_NAME, version: '1' };
/** How the app introduces itself to a service with sessions. */
export const GREETING = { protocolVersion: SESSION_VERSIONS[0]!, capabilities: {}, clientInfo: APP };

export const MAX_ANSWER_BYTES = 10 * 1024 * 1024;
const MAX_TOOLS = 1_000;
const MAX_PAGES = 50;
const MAX_WORDS = 2_000;
/** Levels in the description or the answer of a tool. What is nested deeper breaks whoever walks through it. */
const MAX_LEVELS = 100;
/** A service may ask back. More than this many questions during one request are not answered any more. */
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

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isTooDeep = (value: unknown, levels = MAX_LEVELS): boolean =>
  typeof value === 'object' && value !== null && (levels === 0 || Object.values(value).some((inner) => isTooDeep(inner, levels - 1)));
/** Says how much of a limit is left. The clock of the Mac may be set anew meanwhile. */
const countdown = (limitMs: number): (() => number) => {
  const end = performance.now() + limitMs;
  return () => Math.ceil(end - performance.now());
};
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
export function byLine(onLine: (line: string) => void, onTooLong: () => void, mostBytes = MAX_ANSWER_BYTES): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  let size = 0;
  let over = false;
  const add = (part: Buffer): void => {
    size += part.length;
    if (size > mostBytes) {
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
          o.end().catch(() => {});
        },
      ));
      o.fromProgram.on('close', () => close('The program ended.'));
      o.fromProgram.on('error', () => close('The program ended.'));
      o.toProgram.on('error', () => close('The program ended.'));
      if (o.fromProgram.destroyed) close('The program ended.');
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
  if (isTooDeep(other)) return '[Data was left out: it has too many levels]';
  return other === undefined ? '' : typeof other === 'string' ? other : JSON.stringify(other);
}

function problemOf(tool: JsonObject): string | null {
  if (typeof tool.name !== 'string' || !tool.name) return 'It has no name.';
  if (tool.name.length > 200) return 'Its name is too long.';
  if (hasHidden(tool.name) || /[\t\n\p{Cs}]/u.test(tool.name)) return 'Its name has signs in it that cannot be seen.';
  const schema = tool.inputSchema;
  if (!isObject(schema)) return 'It does not say what it needs.';
  if ((schema.type !== undefined && schema.type !== 'object') || isTooDeep(tool)) return 'What it needs is described in a form that agents cannot use.';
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

type ToolList = Awaited<ReturnType<ServiceClient['listTools']>>;
const byName = (list: ToolList): Map<string, string> => new Map(list.tools.map((tool) => [tool.name, JSON.stringify(tool)]));
const areEqual = (tools: JsonObject[]): boolean => new Set(tools.map((tool) => JSON.stringify(tool))).size === 1;

interface Waiting {
  answer(result: JsonObject): void;
  fail(why: Error): void;
}

class ServiceSession implements ServiceClient {
  private readonly waiting = new Map<number, Waiting>();
  private lastId = 0;
  private questionsBack = 0;
  private version = SESSION_VERSIONS[0]!;
  /** The tools as the caller of this client saw them last. */
  private shown = new Map<string, string>();
  /** The tools of a session that began after that, which the caller has not seen. */
  private offered: Map<string, string> | null = null;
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
    this.questionsBack = 0;
    return new Promise((resolve, reject) => {
      const stop = (kind: 'slow' | 'lost', why: string): void => {
        this.transport.cancel?.(id);
        const notice: RpcMessage = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } };
        // A greeting cannot be taken back.
        if (sent && method !== 'initialize') this.transport.send(notice).catch(() => {});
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
      const message: RpcMessage = { jsonrpc: '2.0', id, method, params: method !== 'initialize' && this.version === NEWEST_VERSION ? withMeta(params) : params };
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
    let greeting: JsonObject;
    try {
      greeting = await this.ask('initialize', GREETING, o);
    } catch (error) {
      const refused = error instanceof Declined || (error instanceof ServiceError && error.kind === 'refused');
      if (refused && (await this.speaksNewest(o))) return;
      throw asAway(error);
    }
    if (typeof greeting.protocolVersion !== 'string' || !SESSION_VERSIONS.includes(greeting.protocolVersion)) {
      throw new ServiceError('old_form', 'The service uses a form of the connection that this app does not know.');
    }
    this.speak(greeting.protocolVersion);
    await this.transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  /** Services without sessions refuse `initialize`. This is how they present themselves. */
  private async speaksNewest(o: { signal: AbortSignal; limitMs: number }): Promise<boolean> {
    const before = this.version;
    this.speak(NEWEST_VERSION);
    const about = await this.ask('server/discover', {}, o).catch(() => null);
    const isRight = Array.isArray(about?.supportedVersions) && about.supportedVersions.includes(NEWEST_VERSION);
    if (!isRight) this.speak(before);
    return isRight;
  }

  private speak(version: string): void {
    this.version = version;
    this.transport.speak?.(version);
  }

  async listTools(signal: AbortSignal): Promise<ToolList> {
    const list = await this.readTools(signal).catch(async (error: unknown) => {
      if (!(error instanceof SessionLost)) throw error;
      await this.begin(signal);
      return this.readTools(signal);
    });
    this.shown = byName(list);
    this.offered = null;
    return list;
  }

  private async readTools(signal: AbortSignal): Promise<ToolList> {
    const left = countdown(this.limits.listMs);
    const found: unknown[] = [];
    const cursors = new Set<unknown>();
    let cursor: unknown;
    do {
      const limitMs = Math.max(1, Math.min(this.limits.connectMs, left()));
      const page = await this.ask('tools/list', cursor === undefined ? {} : { cursor }, { signal, limitMs }).catch(asAwayRejection);
      // An answer without a list says nothing about the tools. It must not look as if all of them were gone.
      if (!Array.isArray(page.tools)) throw new ServiceError('away', 'The service did not say which tools it has.');
      cursors.add(cursor);
      cursor = page.nextCursor ?? undefined;
      const more = cursor !== undefined && !cursors.has(cursor);
      if (found.length + page.tools.length > MAX_TOOLS || (more && cursors.size >= MAX_PAGES)) {
        throw new ServiceError('refused', `The service has more than ${MAX_TOOLS} tools.`);
      }
      found.push(...page.tools);
    } while (cursor !== undefined && !cursors.has(cursor));
    return this.sort(found.filter(isObject));
  }

  /** One bad tool never hides the others. */
  private sort(found: JsonObject[]): ToolList {
    const names = new Map<string, JsonObject[]>();
    for (const tool of found) {
      const name = typeof tool.name === 'string' ? tool.name : '';
      names.set(name, [...(names.get(name) ?? []), tool]);
    }
    const tools: RawTool[] = [];
    const unusable: { name: string; why: string }[] = [];
    for (const [name, same] of names) {
      const why = same.map(problemOf).find((problem) => problem !== null) ?? (areEqual(same) ? null : 'The service has two tools with this name.');
      const raw = why ? null : toRawTool(same[0]!);
      const objection = why ?? this.transport.objection?.(raw!) ?? null;
      if (objection) unusable.push({ name: name.slice(0, 200), why: objection });
      else tools.push(raw!);
    }
    return { tools, unusable };
  }

  /** Fails with `away` or `sign_in` only when the service has surely not carried the call out. */
  async call(tool: string, args: JsonObject, o: { signal: AbortSignal; onSent(): void }): Promise<{ text: string; isError: boolean }> {
    const left = countdown(this.limits.callMs);
    let sent = false;
    const onSent = (): void => {
      if (!sent) o.onSent();
      sent = true;
    };
    const send = (): Promise<JsonObject> => {
      this.checkUnchanged(tool);
      return this.ask('tools/call', { name: tool, arguments: args }, { signal: o.signal, limitMs: left(), onSent });
    };
    try {
      const result = await send().catch(async (error: unknown) => {
        const isSurelyNotDone = error instanceof ServiceError && error.kind === 'away';
        if (!isSurelyNotDone || o.signal.aborted || left() <= 0) throw error;
        if (error instanceof SessionLost) await this.beginAgain(AbortSignal.any([o.signal, AbortSignal.timeout(left())]));
        return send();
      });
      return this.readResult(result);
    } catch (error) {
      if (error instanceof Declined) return { text: error.message, isError: true };
      throw error;
    }
  }

  private async beginAgain(signal: AbortSignal): Promise<void> {
    await this.begin(signal);
    this.offered = byName(await this.readTools(signal));
  }

  /**
   * In a new session the service may offer something else under the same name. Until the caller has listed the tools
   * again, only what is as it was shown is called.
   */
  private checkUnchanged(tool: string): void {
    if (!this.offered) return;
    const before = this.shown.get(tool);
    if (before === undefined || this.offered.get(tool) !== before) {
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
