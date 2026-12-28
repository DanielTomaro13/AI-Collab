/**
 * Child process entry point: starts the server of one checkout. Settings come
 * only from the environment prepared by `server.ts`; no `.env` file is read.
 *
 * It uses `loadConfig()` and `startServer({ config })`, so it also works with
 * checkouts older than the settings for the login folders of Grok and ChatGPT.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

type ConfigModule = typeof import('../src/server/config.js');
type ServerModule = typeof import('../src/server/index.js');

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

  const server = await startServer({ config, skipStartupQr: true });
  process.once('disconnect', () => {
    void server.shutdown().finally(() => process.exit(0));
  });
  process.send?.({ baseUrl: server.baseUrl, cliToken: server.cliToken });
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
