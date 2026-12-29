import fs from 'node:fs';
import path from 'node:path';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { startServer } from '../src/server/index.js';
import type { AdapterTurnRequest } from '../src/shared/types.js';
import { randomFrom, workOn } from './changes-model.js';
import { countSteps } from './kill-at-step.js';

/**
 * Started by `changes-model.test.ts` as a program of its own: the real server with mock agents that
 * do random work. A message `WORK-<seed>` says which; what an agent found and made is put into a file.
 */
const root = process.argv[2]!;
const server = await startServer({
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

function answer({ systemPrompt, prompt, access }: AdapterTurnRequest): string {
  const mark = /@@\w{6}/.exec(systemPrompt)?.[0];
  const seed = [...prompt.matchAll(/WORK-(\d+)/g)].at(-1)?.[1];
  const file = path.join(root, `work-${seed}.json`);
  if (!mark || !seed || !access?.projectDir || fs.existsSync(file)) return 'Nothing to add.';
  const { blocks, ...report } = workOn(randomFrom(Number(seed)), access.projectDir, mark, `agent${seed}`);
  fs.writeFileSync(file, JSON.stringify(report));
  return `Done.\n\n${blocks}\n`;
}
for (const agent of ['claude', 'grok'] as const) {
  const adapter = server.adapters.getAdapter(agent) as MockProviderAdapter;
  adapter.setFaultOptions({ delayMs: 0, chunkSize: 500, customResponse: answer });
}

/** The file `die` holds the number of the step at which the next writing ends with the program. */
function mayDie<A extends unknown[], T>(work: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  return (...args) => {
    const order = path.join(root, 'die');
    if (fs.existsSync(order)) {
      const killAt = Number(fs.readFileSync(order, 'utf8'));
      fs.rmSync(order);
      countSteps({ killAt, hardLinks: true });
    }
    return work(...args);
  };
}
const { changes } = server;
changes.apply = mayDie(changes.apply.bind(changes));
changes.undo = mayDie(changes.undo.bind(changes));
process.stdout.write(`${server.baseUrl}\n`);
