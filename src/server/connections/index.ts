import type { DbClient } from '../db/client.js';
import { TurnCalls, type CallDeps } from './calls.js';
import { GatewayServer } from './gateway.js';
import { ConnectionStore } from './store.js';
import { factsOf, toolsOfTurn } from './turn-tools.js';
import { NO_CONNECTIONS, type Connections } from './types.js';

export { NO_CONNECTIONS, type Connections };

export interface ConnectionsDeps extends Omit<CallDeps, 'store' | 'now'> {
  db: DbClient;
  now?: () => number;
}

/** What the agents can use of the owner's services. Opens nothing before the first turn that has a tool. */
export function createConnections({ db, now = Date.now, ...deps }: ConnectionsDeps): Connections {
  const store = new ConnectionStore(db);
  const gateway = new GatewayServer();
  return {
    async open(turn) {
      const { tools } = toolsOfTurn(turn, store);
      if (tools.length === 0) return null;
      const calls = new TurnCalls({ ...deps, store, now }, turn, tools);
      return gateway.open({
        tools,
        facts: () => factsOf(turn, tools, store),
        call: (given, args, watch) => calls.call(given, args, watch),
      });
    },
    recover: () => store.recover(now()),
    stop: () => gateway.stop(),
  };
}
