import { loadConfig } from '../src/server/config.js';
import { TurnCalls, type CallDeps } from '../src/server/connections/calls.js';
import type { CallWatch, ToolAnswer } from '../src/server/connections/gateway.js';
import { runFactsOf } from '../src/server/connections/run-facts.js';
import { toolsOfTurn } from '../src/server/connections/turn-tools.js';
import type { CallRow, ConnectionRecord, GatewayTurn, JsonObject, OpenService, RawTool } from '../src/server/connections/types.js';
import { createLogger } from '../src/server/logger.js';
import type { ToolActivity } from '../src/shared/access.js';
import { CREATE, offers, SEARCH, type ConnectionsWorld } from './connections-harness.js';

type Answer = Awaited<ReturnType<Awaited<ReturnType<OpenService>>['call']>>;

/** A service in memory that does what a test tells it to, and says what reached it. */
export class FakeService {
  offered: RawTool[] = [SEARCH, CREATE];
  readonly calls: { service: string; tool: string; args: JsonObject }[] = [];
  opened = 0;
  closed = 0;
  /** Before it opens, before it lists its tools, before it answers. */
  onOpen: (connection: ConnectionRecord) => unknown = () => {};
  onList: () => unknown = () => {};
  onCall: (args: JsonObject, o: { signal: AbortSignal; onSent(): void }) => Partial<Answer> | void | Promise<Partial<Answer> | void> = () => {};

  readonly open: OpenService = async (connection) => {
    this.opened += 1;
    await this.onOpen(connection);
    return {
      listTools: async () => {
        await this.onList();
        return offers(...this.offered);
      },
      call: async (tool, args, o) => {
        this.calls.push({ service: connection.name, tool, args });
        const answer = await this.onCall(args, { signal: o.signal, onSent: o.onSent });
        o.onSent();
        return { text: 'It is done.', isError: false, ...answer };
      },
      close: async () => void (this.closed += 1),
    };
  };
}

export interface OneTurn {
  calls: TurnCalls;
  activity: ToolActivity[];
  /** Calls a tool as the program of the agent does. `stop` ends the program. */
  call(given: string, args?: unknown): { answer: Promise<ToolAnswer>; stop(): void; watch: { waits: number; wentOut: number } };
}

export interface CallsWorld {
  service: FakeService;
  events: { messageId: string; waiting: number }[];
  notices: string[];
  deps: CallDeps;
  turn(over?: Partial<GatewayTurn>): OneTurn;
  /** Waits until a question stands there, and gives it back. */
  question(which?: (call: CallRow) => boolean): Promise<CallRow>;
}

export function callsIn(w: ConnectionsWorld, threadId: string, over: Partial<CallDeps> & { yesMs?: number } = {}): CallsWorld {
  const service = new FakeService();
  const events: CallsWorld['events'] = [];
  const notices: string[] = [];
  const { yesMs = 60_000, ...rest } = over;
  const deps: CallDeps = {
    store: w.store,
    runs: runFactsOf(w.db),
    config: { ...loadConfig({}, { envFilePath: null, baseEnv: {} }), toolYesTimeoutMs: yesMs },
    logger: createLogger('error'),
    openService: service.open,
    publish: ({ messageId, waiting }) => events.push({ messageId, waiting }),
    notify: (what) => notices.push(what),
    now: Date.now,
    lookMs: 3,
    ...rest,
  };
  return {
    service,
    events,
    notices,
    deps,
    turn(change = {}) {
      const activity: ToolActivity[] = [];
      const turn: GatewayTurn = {
        threadId, runId: 'run-1', messageId: 'message-1', agent: 'claude', connections: w.store.list().map(({ id }) => id),
        may: 'act', unattended: false, onActivity: (one) => activity.push(one), ...change,
      };
      const calls = new TurnCalls(deps, turn, toolsOfTurn(turn, w.store).tools);
      return {
        calls,
        activity,
        call(given, args = {}) {
          const stop = new AbortController();
          const watch = { waits: 0, wentOut: 0 };
          const told: CallWatch = {
            signal: stop.signal,
            ownerWaits() {
              watch.waits += 1;
              return () => void (watch.waits -= 1);
            },
            wentOut: () => void (watch.wentOut += 1),
          };
          return { answer: calls.call(given, args, told), stop: () => stop.abort(), watch };
        },
      };
    },
    async question(which = () => true) {
      for (let look = 0; look < 1_000; look += 1) {
        const found = w.store.callsOf(threadId).find((call) => call.state === 'waiting' && which(call));
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      throw new Error('Nobody was asked.');
    },
  };
}
