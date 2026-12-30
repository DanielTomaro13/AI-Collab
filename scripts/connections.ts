import { spawn } from 'node:child_process';
import { openMacPage } from '../src/server/connections/mac-page.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import { newsInWords, placeInWords, stateOf, toolsInWords } from '../src/server/connections/words.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { nameAgents } from '../src/shared/wording.js';

const USAGE = `The services that your agents can use. They can only be connected here, on this Mac.

  npm run connections                  Open the page for them in your browser
  npm run connections -- list          List them
  npm run connections -- off <name>    Stop agents using one of them
  npm run connections -- off all       Stop agents using any of them
`;

function describe(connection: ConnectionRecord): string {
  const { name, agents, tools } = connection;
  const news = newsInWords(connection);
  return [
    name,
    `  ${stateOf(connection).words}. ${placeInWords(connection)}`,
    `  ${toolsInWords(tools)}. ${agents.length > 0 ? nameAgents(agents) : 'No agent'} may use it.`,
    ...(news ? [`  ${news}`] : []),
  ].join('\n');
}

function list(store: ConnectionStore): string {
  const connections = store.list();
  if (connections.length === 0) return `Nothing is connected yet.\n\n${USAGE}`;
  return `${connections.map(describe).join('\n\n')}\n`;
}

function switchOff(store: ConnectionStore, wanted: string): string {
  const connections = store.list();
  const name = wanted.normalize('NFC').toLowerCase();
  const found = connections.filter((one) => name === 'all' || one.id === wanted || one.name.normalize('NFC').toLowerCase() === name);
  if (!name) throw new Error('Give the name of one of them, or "all".');
  if (found.length === 0) throw new Error(name === 'all' ? 'Nothing is connected yet.' : `No connection is called "${wanted}".`);
  for (const { id } of found) store.lower(id, { isOn: false });
  const names = found.map((one) => `"${one.name}"`).join(', ');
  return `Agents can no longer use ${names}, also in answers they are writing now. To switch it on again: npm run connections\n`;
}

/** The address that works once, because everybody on this Mac can read what a program is started with. */
function openBrowser(address: string): void {
  spawn('/usr/bin/open', [address], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function showPage(db: DbClient): Promise<void> {
  const page = await openMacPage({ config: loadConfig(), db });
  // Only when somebody sits in front of it.
  const opens = process.platform === 'darwin' && process.stdout.isTTY;
  if (opens) openBrowser(page.once);
  process.stdout.write(`${opens ? 'The page opens in your browser. If it does not, open' : 'Open'} this address on your Mac:\n\n  ${page.url}\n\n`);
  process.stdout.write('Do not pass it on. Keep this window open while you use the page. To end it, press Ctrl+C.\n');
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => void page.close());
  await page.ended;
  process.stdout.write('\nThe page is closed.\n');
  // Work that does not listen, such as a request to a service, must not keep the window busy.
  setTimeout(() => process.exit(), 1_000).unref();
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== undefined && !['list', 'off'].includes(command)) {
    const wantsHelp = ['-h', '--help', 'help'].includes(command);
    if (!wantsHelp) throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
    return void process.stdout.write(USAGE);
  }
  const db = new DbClient(loadConfig().paths.dbPath);
  try {
    if (command === undefined) return await showPage(db);
    const store = new ConnectionStore(db);
    process.stdout.write(command === 'list' ? list(store) : switchOff(store, rest.join(' ').trim()));
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
