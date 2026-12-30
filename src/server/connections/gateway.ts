import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { parseExactly } from './digest.js';
import { isObject } from './json-rpc.js';
import { OWN_PORTS } from './safe-fetch.js';
import type { JsonObject, TurnGateway } from './types.js';

/** The older form of the protocol, which all four programs speak. */
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_REQUEST_BYTES = 1024 * 1024;
/** A program ends a call that is silent for minutes, and the owner may need that long. */
const SIGN_OF_LIFE_MS = 15_000;
const SIGN_OF_LIFE = ': still at work\n\n';
const IDLE_MS = 60_000;

/** A tool as an agent's program sees it. */
export interface GatewayTool { given: string; title: string; description: string; schema: JsonObject; looks: boolean }
/** Text only: Claude gives its model nothing else when there is something else. */
export interface ToolAnswer { text: string; isError: boolean }

/** What the gateway tells one call, and what the call tells the gateway. */
export interface CallWatch {
  /** The program does not wait any more, or the turn is over. */
  signal: AbortSignal;
  /** From here on the call waits for the owner, until what it returns is called. */
  ownerWaits(): () => void;
  /** Something was sent to a service. */
  wentOut(): void;
}

/** The tools of one agent for one message. */
export interface TurnParts {
  tools: readonly GatewayTool[];
  facts(): TurnGateway['facts'];
  /** `args` is what the program sent, read exactly. Never throws for what an agent did wrong: that is an answer too. */
  call(given: string, args: unknown, watch: CallWatch): Promise<ToolAnswer>;
}

type CallId = string | number;

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
const STOPPED: ToolAnswer = { text: 'The call was stopped.', isError: true };
const asContent = ({ text, isError }: ToolAnswer) => ({ content: [{ type: 'text', text }], isError });

/** The time in which at least one of several things went on. Not from the time of day, which can be set meanwhile. */
class Clock {
  private open = 0;
  private since = 0;
  private total = 0;

  /** Returns what ends it. Ending it twice counts once. */
  start(): () => void {
    if (this.open === 0) this.since = performance.now();
    this.open += 1;
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      this.open -= 1;
      if (this.open === 0) this.total += performance.now() - this.since;
    };
  }

  ms(): number {
    return this.total + (this.open > 0 ? performance.now() - this.since : 0);
  }
}

class OpenTurn implements TurnGateway {
  readonly key = randomBytes(32).toString('base64url');
  readonly tools: TurnGateway['tools'];
  private readonly held = new Clock();
  private readonly owner = new Clock();
  /** By what ends them: two programs of one turn may give their calls the same id. */
  private readonly calls = new Map<AbortController, CallId>();
  private isAsked = false;
  private isUsed = false;
  private isOver = false;

  constructor(
    readonly port: number,
    private readonly parts: TurnParts,
    private readonly onClose: (turn: OpenTurn) => void,
  ) {
    this.tools = parts.tools.map(({ given, title }) => ({ given, title }));
  }

  get facts(): TurnGateway['facts'] {
    return this.parts.facts();
  }

  heldMs = (): number => this.held.ms();
  ownerMs = (): number => this.owner.ms();
  wasAsked = (): boolean => this.isAsked;
  used = (): boolean => this.isUsed;

  close = (): void => {
    this.isOver = true;
    for (const call of this.calls.keys()) call.abort();
    this.onClose(this);
  };

  list(): JsonObject[] {
    this.isAsked = true;
    return this.parts.tools.map(({ given, title, description, schema, looks }) => ({
      name: given,
      title,
      description,
      inputSchema: schema,
      annotations: { title, readOnlyHint: looks },
    }));
  }

  cancel(id: CallId): void {
    for (const [call, known] of this.calls) if (known === id) call.abort();
  }

  async call(id: CallId, name: string, args: unknown, stop: AbortController): Promise<ToolAnswer> {
    // The turn or the program may have ended while the request was still on its way.
    if (this.isOver || stop.signal.aborted) return STOPPED;
    const release = this.held.start();
    const waits: (() => void)[] = [];
    this.calls.set(stop, id);
    const stopped = new Promise<ToolAnswer>((resolve) => {
      stop.signal.addEventListener('abort', () => resolve(STOPPED), { once: true });
    });
    const answer = this.parts.call(name, args, {
      signal: stop.signal,
      ownerWaits: () => {
        const end = this.owner.start();
        waits.push(end);
        // A call that is over does not wait for anybody.
        if (stop.signal.aborted) end();
        return end;
      },
      wentOut: () => (this.isUsed = true),
    });
    try {
      return await Promise.race([answer, stopped]);
    } finally {
      for (const end of waits) end();
      release();
      this.calls.delete(stop);
    }
  }
}

/** What a program sent. With a `problem` the text could be read in more than one way. */
function readMessage(text: string): { message: unknown; problem?: string } {
  try {
    return { message: parseExactly(text) };
  } catch (error) {
    try {
      return { message: JSON.parse(text), problem: (error as Error).message };
    } catch {
      return { message: undefined };
    }
  }
}

/** Nothing but a program on this Mac that was given the address talks to the gateway. */
function isFromElsewhere(c: Context, port: number): boolean {
  const names = Object.keys(c.req.header());
  return (
    c.req.header('origin') !== undefined ||
    c.req.header('host') !== `127.0.0.1:${port}` ||
    names.some((name) => name.startsWith('x-forwarded-') || name.startsWith('tailscale-'))
  );
}

/**
 * Where the agents' programs find the tools of their turn: on a port of its own, which nothing publishes. Open only
 * while a turn has tools. Each turn has its own key, which ends with it.
 */
export class GatewayServer {
  private readonly turns = new Map<string, OpenTurn>();
  private listening: Promise<{ server: ServerType; port: number }> | null = null;
  private idle: NodeJS.Timeout | undefined;

  constructor(private readonly o: { idleMs?: number; signOfLifeMs?: number } = {}) {}

  async open(parts: TurnParts): Promise<TurnGateway> {
    clearTimeout(this.idle);
    this.listening ??= this.listen();
    try {
      const { port } = await this.listening;
      const turn = new OpenTurn(port, parts, (closed) => this.forget(closed));
      clearTimeout(this.idle);
      this.turns.set(hashOf(`Bearer ${turn.key}`), turn);
      return turn;
    } catch (error) {
      this.listening = null;
      throw error;
    }
  }

  async stop(): Promise<void> {
    for (const turn of [...this.turns.values()]) turn.close();
    clearTimeout(this.idle);
    const listening = this.listening;
    this.listening = null;
    const open = await listening?.catch(() => null);
    if (!open) return;
    OWN_PORTS.delete(open.port);
    await new Promise<void>((resolve) => {
      open.server.close(() => resolve());
      if ('closeAllConnections' in open.server) open.server.closeAllConnections();
    });
  }

  private forget(turn: OpenTurn): void {
    if (!this.turns.delete(hashOf(`Bearer ${turn.key}`)) || this.turns.size > 0) return;
    this.idle = setTimeout(() => void this.stop(), this.o.idleMs ?? IDLE_MS);
    this.idle.unref();
  }

  private listen(): Promise<{ server: ServerType; port: number }> {
    return new Promise((resolve, reject) => {
      const server = serve({ fetch: this.app(() => (server.address() as AddressInfo).port).fetch, hostname: '127.0.0.1', port: 0 }, ({ port }) => {
        // A service of the owner's home network must not lead back to the app.
        OWN_PORTS.add(port);
        resolve({ server, port });
      });
      server.once('error', reject);
    });
  }

  private app(port: () => number): Hono<{ Variables: { turn: OpenTurn } }> {
    const app = new Hono<{ Variables: { turn: OpenTurn } }>();
    app.use('/mcp', async (c, next) => {
      if (isFromElsewhere(c, port())) return c.body(null, 403);
      const turn = this.turns.get(hashOf(c.req.header('authorization') ?? ''));
      if (!turn) return c.body(null, 401);
      if (c.req.method !== 'POST') return c.body(null, 405);
      c.set('turn', turn);
      return next();
    });
    app.use('/mcp', bodyLimit({ maxSize: MAX_REQUEST_BYTES, onError: (c) => c.body(null, 413) }));
    app.post('/mcp', async (c) => this.answer(c, c.get('turn'), readMessage(await c.req.text())));
    app.notFound((c) => c.body(null, isFromElsewhere(c, port()) ? 403 : 404));
    app.onError((_error, c) => c.body(null, 500));
    return app;
  }

  private answer(c: Context, turn: OpenTurn, { message, problem }: ReturnType<typeof readMessage>): Response {
    const { id, method, params = {} } = (isObject(message) ? message : {}) as { id?: unknown; method?: unknown; params?: JsonObject };
    const isId = (value: unknown): value is CallId => typeof value === 'string' || typeof value === 'number';
    const fail = (code: number, text: string, status: 200 | 400 = 200) =>
      c.json({ jsonrpc: '2.0', id: isId(id) ? id : null, error: { code, message: text } }, status);
    if (message === undefined) return fail(-32700, 'This is not JSON.', 400);
    if (typeof method !== 'string' || !isObject(params)) return fail(-32600, 'This is not a request.', 400);
    if (!isId(id)) {
      if (method === 'notifications/cancelled' && isId(params.requestId)) turn.cancel(params.requestId);
      return c.body(null, 202);
    }
    const succeed = (result: JsonObject) => c.json({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion as string;
        return succeed({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'ai-collab', version: '1' },
        });
      }
      case 'ping':
        return succeed({});
      case 'tools/list':
        return succeed({ tools: turn.list() });
      case 'tools/call':
        if (typeof params.name !== 'string') return fail(-32602, 'The name of the tool is missing.');
        if (problem) return succeed(asContent({ text: `Nothing was sent. ${problem}`, isError: true }));
        return this.stream(c, turn, id, params.name, params.arguments ?? {});
      default:
        return fail(-32601, 'This method is not known here.');
    }
  }

  /** The stream begins at once and shows signs of life, because the owner may need minutes for the answer. */
  private stream(c: Context, turn: OpenTurn, id: CallId, name: string, args: unknown): Response {
    return streamSSE(c, async (stream) => {
      const stop = new AbortController();
      stream.onAbort(() => stop.abort());
      const live = (): void => void stream.write(SIGN_OF_LIFE).catch(() => undefined);
      live();
      const beat = setInterval(live, this.o.signOfLifeMs ?? SIGN_OF_LIFE_MS);
      let answer: ToolAnswer;
      try {
        answer = await turn.call(id, name, args, stop);
      } catch {
        answer = { text: 'The app could not do this. Go on without it.', isError: true };
      } finally {
        clearInterval(beat);
      }
      await stream.writeSSE({ event: 'message', data: JSON.stringify({ jsonrpc: '2.0', id, result: asContent(answer) }) });
    });
  }
}
