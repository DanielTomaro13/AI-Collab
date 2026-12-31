import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../src/server/config.js';
import { openServiceWith } from '../src/server/connections/client.js';
import { installedEntry, programDirs, programProblem, type ProgramTarget } from '../src/server/connections/program-files.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import { ServiceError, type ConnectionRecord, type OpenService } from '../src/server/connections/types.js';
import { newsInWords, stateOf, toolsInWords } from '../src/server/connections/words.js';
import type { DbClient } from '../src/server/db/client.js';
import { boxProblem, NO_SANDBOX } from '../src/server/sandbox/connection.js';
import { nameAgents } from '../src/shared/wording.js';

const LOOK_MS = 10_000;
const HOW = 'To see to it: npm run connections';

interface Options {
  /** For a report that is shown to others. */
  hideNames?: boolean;
  open?: OpenService;
  /** Why no program can start in this protection, or null. */
  boxProblem?: typeof boxProblem;
}

function readConnections(dbPath: string): ConnectionRecord[] {
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // Missing before the database was upgraded.
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connections'`).get()) return [];
    const reader: Pick<DbClient, 'all'> = { all: <T>(sql: string) => db.prepare(sql).all() as T[] };
    return new ConnectionStore(reader as DbClient).list();
  } finally {
    db.close();
  }
}

/** Asks a service for its tools, as the app does. Nothing is used, and no program is started for it. */
async function webProblem(connection: ConnectionRecord, open: OpenService): Promise<string | null> {
  const signal = AbortSignal.timeout(LOOK_MS);
  try {
    const service = await open(connection, signal);
    try {
      await service.listTools(signal);
    } finally {
      await service.close();
    }
    return null;
  } catch (error) {
    if (!(error instanceof ServiceError)) return 'could not be looked at';
    return error.kind === 'sign_in' ? 'needs your sign-in or key again' : `does not work now: ${error.message}`;
  }
}

async function programTrouble({ id, target }: ConnectionRecord, config: AppConfig, look: typeof boxProblem): Promise<string | null> {
  const program = target as ProgramTarget;
  const problem = programProblem(program, config);
  if (problem) return `does not work now: ${problem}`;
  const { code, state } = programDirs(config, id);
  if (!installedEntry(code, program.entry)) return 'is not installed on this Mac any more. Remove it, and connect it again';
  const { folder, internet } = program;
  const why = await look({ codeDir: code, stateDir: state, internet, appDataDir: config.dataDir, machinesDir: config.paths.machinesDir, ...(folder ? { folder } : {}) });
  return why ? `does not work now: ${NO_SANDBOX.replace(/\.$/, '')} (${why})` : null;
}

/** A line for each connection: whether it works now, and what to do when it does not. None when nothing is connected. */
export async function checkConnections(config: AppConfig, o: Options = {}) {
  let connections: ConnectionRecord[];
  try {
    connections = readConnections(config.paths.dbPath);
  } catch {
    return [{ name: 'Connections', status: 'warn' as const, summary: 'could not be looked up in the database' }];
  }
  const open = o.open ?? openServiceWith(config);
  return Promise.all(
    connections.map(async (connection, at) => {
      const { tone, words } = stateOf(connection);
      const name = o.hideNames ? `Connection ${at + 1}` : `Connection “${connection.name}”`;
      const plain = (text: string): string => (o.hideNames ? text.replaceAll(connection.name, 'It') : text);
      if (!connection.isOn) {
        return { name, status: tone === 'look' ? ('warn' as const) : ('pass' as const), summary: words.toLowerCase(), ...(tone === 'look' ? { detail: HOW } : {}) };
      }
      const problem = connection.kind === 'web' ? await webProblem(connection, open) : await programTrouble(connection, config, o.boxProblem ?? boxProblem);
      if (problem) return { name, status: 'warn' as const, summary: plain(problem), detail: HOW };
      const summary = `works; ${toolsInWords(connection.tools)}, for ${connection.agents.length > 0 ? nameAgents(connection.agents) : 'no agent'}`;
      const news = newsInWords(connection);
      return news ? { name, status: 'warn' as const, summary, detail: `${plain(news)} ${HOW}` } : { name, status: 'pass' as const, summary };
    }),
  );
}
