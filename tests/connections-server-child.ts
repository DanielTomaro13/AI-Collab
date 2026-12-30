import path from 'node:path';
import { ConnectionStore } from '../src/server/connections/store.js';
import { startServer } from '../src/server/index.js';

/**
 * Started by `connections-killed-server.test.ts` as a program of its own: the real server with mock agents, which kills
 * itself at one moment of a step in a connection. Says its address.
 */
export interface ConnectionsServerTask {
  root: string;
  /**
   * `allowed`: may go out, and has not begun. `begun`: on record as begun, and nothing is sent. `answered`: the service
   * has done it, and that is not on record. `noted`: it is, and the agent does not know. Null: only from outside.
   */
  diesWhen: 'allowed' | 'begun' | 'answered' | 'noted' | null;
}

const { root, diesWhen } = JSON.parse(process.argv[2]!) as ConnectionsServerTask;

function die(): never {
  process.kill(process.pid, 'SIGKILL');
  for (;;) {
    // The signal ends this.
  }
}

const { begin, move, keepResult } = ConnectionStore.prototype;
ConnectionStore.prototype.begin = function (this: ConnectionStore, ...args) {
  if (diesWhen === 'allowed') die();
  const isBegun = begin.apply(this, args);
  if (isBegun && diesWhen === 'begun') die();
  return isBegun;
};
ConnectionStore.prototype.move = function (this: ConnectionStore, ...args) {
  if (args[2] === 'done' && diesWhen === 'answered') die();
  return move.apply(this, args);
};
ConnectionStore.prototype.keepResult = function (this: ConnectionStore, ...args) {
  if (diesWhen === 'noted') die();
  return keepResult.apply(this, args);
};

const { baseUrl } = await startServer({
  envOverrides: {
    HOST: '127.0.0.1',
    PORT: '0',
    AI_COLLAB_DATA_DIR: path.join(root, 'app/data'),
    AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
    AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
    AI_COLLAB_DEV_NO_AUTH: 'true',
    LOG_LEVEL: 'error',
    CAFFEINATE_MODE: 'off',
  },
  configOptions: { envFilePath: null, baseEnv: {} },
  skipCaffeinate: true,
  skipStartupQr: true,
});
process.stdout.write(`${baseUrl}\n`);
