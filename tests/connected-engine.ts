import { ConnectionStore } from '../src/server/connections/store.js';
import { Widen } from '../src/server/connections/store-widen.js';
import type { CallRow, ConnectionRecord, RawTool } from '../src/server/connections/types.js';
import type { AdapterTurnRequest } from '../src/shared/types.js';
import { connect, type ConnectOptions } from './connections-harness.js';
import { bootEngine } from './engine-harness.js';
import { notebook, startStandInService, type StandInOptions, type StandInService } from './stand-in-service.js';

/** The real server with mock agents and with a service that they can use. */

export const RAW: RawTool[] = notebook().map(({ answer: _answer, ...tool }) => tool as RawTool);

/** Calls a tool as the program of an agent does, and gives back what the agent reads. */
export async function useTool({ gateway, signal }: Pick<AdapterTurnRequest, 'gateway' | 'signal'>, name: string, args: object = {}): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${gateway!.port}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${gateway!.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal,
  });
  const last = (await res.text()).split('\n').findLast((line) => line.startsWith('data: '))!;
  return (JSON.parse(last.slice(6)) as { result: { content: { text: string }[] } }).result.content.map(({ text }) => text).join('');
}

export type ConnectedEngine = Awaited<ReturnType<typeof bootConnected>>;

export async function bootConnected(opts: Parameters<typeof bootEngine>[0] = {}, how: StandInOptions = {}) {
  const service: StandInService = await startStandInService(how);
  const t = await bootEngine(opts);
  const { db } = t.server.repo;
  const store = new ConnectionStore(db);
  const widen = new Widen(db);
  return {
    ...t,
    service,
    store,
    widen,
    connect: (o: ConnectOptions = {}): ConnectionRecord => connect(db, { tools: RAW, url: service.url, atHome: true, ...o }),
    /** A conversation in which these are on. */
    threadWith(...connections: ConnectionRecord[]): string {
      const { id } = t.thread();
      for (const connection of connections) widen.switchOn(id, connection.id);
      return id;
    },
    /** Waits until a question stands there. */
    question: (threadId: string, which: (call: CallRow) => boolean = () => true): Promise<CallRow> =>
      t.waitFor(() => store.callsOf(threadId).find((call) => call.state === 'waiting' && which(call)), 'a question'),
    /** The owner says yes on the Mac. */
    yes: (call: CallRow, answer: 'once' | 'always' = 'once') => widen.allow(call.id, call.digest, answer, 'This Mac'),
    /** The owner says no in the app. */
    no: (call: CallRow, why?: string) => t.api(`/api/tool-calls/${call.id}/answer`, 'POST', { answer: 'no', why }),
  };
}
