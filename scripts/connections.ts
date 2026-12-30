import { ConnectionStore } from '../src/server/connections/store.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import { newsInWords, placeInWords, stateOf, toolsInWords } from '../src/server/connections/words.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { joinNames, nameAgents } from '../src/shared/wording.js';
import { findNamed, showMacPage } from './show-mac-page.js';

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
  const found = findNamed(store.list(), wanted, 'Nothing is connected yet.', `No connection is called "${wanted}".`);
  for (const { id } of found) store.lower(id, { isOn: false });
  const names = joinNames(found.map((one) => `"${one.name}"`));
  return `Agents can no longer use ${names}, also in answers they are writing now. To switch ${found.length === 1 ? 'it' : 'them'} on again: npm run connections\n`;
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
    if (command === undefined) return await showMacPage(db);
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
