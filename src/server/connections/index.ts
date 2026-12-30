import type { DbClient } from '../db/client.js';
import { TurnCalls, type CallDeps } from './calls.js';
import { GatewayServer } from './gateway.js';
import { plainName } from './results.js';
import { runFactsOf } from './run-facts.js';
import { ConnectionStore } from './store.js';
import { factsOf, READ_MORE, toolsOfTurn } from './turn-tools.js';
import { NO_CONNECTIONS, type Connections } from './types.js';

export { NO_CONNECTIONS, type Connections };

export interface ConnectionsDeps extends Omit<CallDeps, 'store' | 'runs' | 'now'> {
  db: DbClient;
  now?: () => number;
}

/** What the agents can use of the owner's services. Opens nothing before the first turn that has a tool. */
export function createConnections({ db, now = Date.now, ...deps }: ConnectionsDeps): Connections {
  const store = new ConnectionStore(db);
  const runs = runFactsOf(db);
  const gateway = new GatewayServer();
  return {
    async open(turn) {
      const { tools, leftOut } = toolsOfTurn(turn, store);
      if (tools.length === 0) return null;
      const calls = new TurnCalls({ ...deps, store, runs, now }, turn, tools);
      const opened = await gateway.open({
        tools: [...tools, READ_MORE],
        facts: () => factsOf(turn, tools, store),
        call: (given, args, watch) => calls.call(given, args, watch),
      });
      const { close } = opened;
      opened.close = () => {
        close();
        calls.close();
      };
      return Object.assign(opened, { leftOut: leftOut.map(({ title, connection }) => `${plainName(connection.name)}, ${plainName(title)}`) });
    },
    endRun(runId) {
      const ended = store.endRun(runId, now());
      if (ended.length === 0) return;
      const waiting = store.waiting().find(({ threadId }) => threadId === ended[0]!.threadId)?.calls ?? 0;
      for (const { threadId, messageId } of ended) deps.publish({ threadId, runId, messageId, waiting });
    },
    recover: () => store.recover(now()),
    stop: () => gateway.stop(),
  };
}
