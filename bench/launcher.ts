/**
 * Child process entry point: starts the server of one checkout. Settings come
 * only from the environment prepared by `server.ts`; no `.env` file is read.
 *
 * It uses `loadConfig()` and `startServer({ config })`, so it also works with
 * checkouts older than the settings for the login folders of Grok and ChatGPT.
 *
 * What has no route in the app is asked for with a message, see `LauncherRequests`.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { StartRunOptions } from '../src/server/orchestrator/engine.js';
import { systemClock } from '../src/server/clock.js';
import type { RunRecord } from '../src/shared/types.js';

type ConfigModule = typeof import('../src/server/config.js');
type ServerModule = typeof import('../src/server/index.js');

/** What the library suite needs beyond the app's own routes: what is asked for, and what comes back. */
export interface LauncherRequests {
  /** Texts and earlier results that nobody has saved. */
  startRun: [StartRunOptions, RunRecord];
  /** Folders are only added on the Mac, so there is no route for it. Gives its id. */
  addFolder: [{ name: string; path: string }, string];
  /** Lets the server think that it is so many days later. */
  moveClock: [{ days: number }, null];
}
export type LauncherQuestion = { id: number; what: keyof LauncherRequests; about: unknown };
export type LauncherReply = { id: number; reply?: unknown; error?: { code: string; message: string; status: number } };

const DAY_MS = 24 * 60 * 60 * 1000;

async function main(): Promise<void> {
  const serverDir = process.argv[2];
  if (!serverDir) throw new Error('Usage: launcher <checkout>');
  const source = (file: string): string => pathToFileURL(path.join(serverDir, 'src', 'server', file)).href;
  const { loadConfig } = (await import(source('config.ts'))) as ConfigModule;
  const { startServer } = (await import(source('index.ts'))) as ServerModule;

  const config = loadConfig(undefined, { envFilePath: null });
  const grokHome = process.env.AI_COLLAB_GROK_HOME_DIR;
  if (grokHome) config.paths.grokHomeDir = grokHome;
  const codexHome = process.env.AI_COLLAB_CODEX_HOME_DIR;
  if (codexHome) config.paths.codexHomeDir = codexHome;

  let daysAhead = 0;
  const clock = { ...systemClock, now: () => systemClock.now() + daysAhead * DAY_MS };
  const server = await startServer({ config, skipStartupQr: true, clock });
  process.once('disconnect', () => {
    void server.shutdown().finally(() => process.exit(0));
  });

  const answers: { [What in keyof LauncherRequests]: (about: LauncherRequests[What][0]) => unknown } = {
    startRun: async (options) => (await server.engine.startRun(options)).run,
    addFolder: (folder) => server.repo.createProject(folder).id,
    moveClock: ({ days }) => {
      daysAhead = days;
      return null;
    },
  };
  process.on('message', ({ id, what, about }: LauncherQuestion) => {
    void Promise.resolve()
      .then(() => (answers[what] as (about: unknown) => unknown)(about))
      .then(
        (reply): LauncherReply => ({ id, reply }),
        (err: unknown): LauncherReply => {
          // The class of these errors belongs to the checkout that runs here, so only their shape tells them apart.
          const { code = 'BENCH_ERROR', status = 500 } = (err ?? {}) as { code?: string; status?: number };
          return { id, error: { code, status, message: err instanceof Error ? err.message : String(err) } };
        },
      )
      .then((answer) => process.send?.(answer));
  });
  process.send?.({ baseUrl: server.baseUrl, cliToken: server.cliToken });
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
