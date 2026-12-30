import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { agrees } from '../src/server/linked/link.js';
import { permitsOf } from '../src/server/linked/permit.js';
import { LinkedStore } from '../src/server/linked/store.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import { whereWords } from '../src/shared/linked.js';
import { joinNames } from '../src/shared/wording.js';
import { findNamed, showMacPage } from './show-mac-page.js';

const USAGE = `Other AIs that you linked, such as Ollama, LM Studio, DeepSeek or Qwen. They can only be linked here, on this Mac.

  npm run ais                  Open the page for them in your browser
  npm run ais -- list          List them
  npm run ais -- off <name>    Switch one of them off
  npm run ais -- off all       Switch all of them off
`;

function describe(ai: LinkedAi, isHere: boolean): string {
  const { name, short, settings, isOn } = ai;
  const { fast, deep } = settings.models;
  const state = settings.testedAt === null ? 'Not tested yet' : isOn ? 'Switched on' : 'Switched off';
  const stands = isHere ? `${state}. ${whereWords(ai)}` : 'Not linked on this Mac. It comes from a backup, and nobody can ask it until you link it here.';
  return `${name} (@${short})\n  ${stands}\n  ${fast === deep ? fast : `${fast}, with Deep ${deep}`}`;
}

function list(store: LinkedStore, dataDir: string): string {
  const permits = permitsOf(dataDir);
  const isHere = (ai: LinkedAi): boolean => {
    const permit = permits.read(ai.id);
    return permit !== null && agrees({ ai, permit });
  };
  const ais = store.there();
  if (ais.length === 0) return `No other AI is linked yet.\n\n${USAGE}`;
  return `${ais.map((ai) => describe(ai, isHere(ai))).join('\n\n')}\n`;
}

function switchOff(store: LinkedStore, wanted: string): string {
  const ais = store.there();
  const byShort = ais.find(({ short }) => short === wanted.replace(/^@/, '').toLowerCase());
  const found = byShort ? [byShort] : findNamed(ais, wanted, 'No other AI is linked yet.', `No linked AI is called "${wanted}".`);
  for (const { id } of found) store.setOn(id, false);
  const names = joinNames(found.map((one) => `"${one.name}"`));
  return `Nobody can ask ${names} any more, and answers that ${found.length === 1 ? 'it is' : 'they are'} writing now stop. To switch ${found.length === 1 ? 'it' : 'them'} on again: npm run ais\n`;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== undefined && !['list', 'off'].includes(command)) {
    const wantsHelp = ['-h', '--help', 'help'].includes(command);
    if (!wantsHelp) throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
    return void process.stdout.write(USAGE);
  }
  const config = loadConfig();
  const db = new DbClient(config.paths.dbPath);
  try {
    if (command === undefined) return await showMacPage(db, '/ais');
    const store = new LinkedStore(db);
    process.stdout.write(command === 'list' ? list(store, config.dataDir) : switchOff(store, rest.join(' ').trim()));
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
