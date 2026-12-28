import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../src/server/index.js';
import { countSteps } from './kill-at-step.js';

/**
 * Started by `changes-killed-server.test.ts` as a program of its own: the real server, which kills
 * itself in the middle of applying or undoing. Says its address, and then how many steps it took.
 */
export interface ServerTask {
  root: string;
  /** 0 only counts. */
  killAt: number;
}

const { root, killAt } = JSON.parse(process.argv[2]!) as ServerTask;
const { baseUrl, changes } = await startServer({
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

/** From the request on, every step to a file and every statement of its own counts. */
async function counted<T>(work: () => Promise<T>): Promise<T> {
  const steps = countSteps({ killAt, hardLinks: true }, [{ owner: DatabaseSync.prototype, names: ['exec'] }]);
  const result = await work();
  process.stdout.write(`${steps()}\n`);
  return result;
}
const [apply, undo] = [changes.apply.bind(changes), changes.undo.bind(changes)];
changes.apply = (...args) => counted(() => apply(...args));
changes.undo = (...args) => counted(() => undo(...args));
process.stdout.write(`${baseUrl}\n`);
