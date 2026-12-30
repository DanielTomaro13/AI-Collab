import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../src/server/config.js';
import { ServiceError } from '../src/server/connections/types.js';
import type { DbClient } from '../src/server/db/client.js';
import { agrees } from '../src/server/linked/link.js';
import { modelsOf, ollamaAt } from '../src/server/linked/lists.js';
import { permitsOf } from '../src/server/linked/permit.js';
import { LinkedStore } from '../src/server/linked/store.js';
import type { LinkedAi, OpenLink } from '../src/server/linked/types.js';
import { whereWords } from '../src/shared/linked.js';
import type { CliCheck } from './check-clis.js';

const LOOK_MS = 5_000;
const HOW = 'To see to it: npm run ais';

interface Ais {
  checks: CliCheck[];
  /** One of them can answer, so nobody needs the programs of the four. */
  isAnyReady: boolean;
}

function read(dbPath: string): { ais: LinkedAi[]; stopped: Map<string, string> } {
  const nothing = { ais: [], stopped: new Map<string, string>() };
  if (!fs.existsSync(dbPath)) return nothing;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // Missing before the database was upgraded.
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'linked_ais'`).get()) return nothing;
    const reader: Pick<DbClient, 'all'> = { all: <T>(sql: string) => db.prepare(sql).all() as T[] };
    const states = reader.all<{ provider: string; state: string }>('SELECT provider, state FROM provider_circuit_state');
    return { ais: new LinkedStore(reader as DbClient).there(), stopped: new Map(states.map(({ provider, state }) => [provider, state])) };
  } finally {
    db.close();
  }
}

/** Asks an own computer for its list, as the page on the Mac does. No model is asked anything. */
async function trouble(link: OpenLink, hideNames = false): Promise<string | null> {
  const signal = AbortSignal.timeout(LOOK_MS);
  const { speaks, settings } = link.ai;
  try {
    const isOllama = speaks === 'ollama' ? await ollamaAt(link, signal) : 'yes';
    if (isOllama !== 'yes') return isOllama === 'old' ? 'its Ollama is too old. Update Ollama' : 'another program answers there now';
    const list = await modelsOf(link, signal);
    const gone = [...new Set(Object.values(settings.models))].filter((name) => list && !list.models.some((model) => model.name === name));
    return gone.length > 0 ? `answers, but does not have ${hideNames ? 'its model' : `the model ${gone.join(' and ')}`} any more` : null;
  } catch (error) {
    if (!(error instanceof ServiceError)) return 'does not answer now';
    return error.kind === 'sign_in' ? 'needs a new key' : 'does not answer now. Is that computer on, and the program open?';
  }
}

/**
 * A line for each linked AI. Own computers are looked at, companies are not: nobody there has to hear of it. None when
 * nothing is linked. `hideNames`: for a report that is shown to others.
 */
export async function checkAis(config: AppConfig, o: { hideNames?: boolean } = {}): Promise<Ais> {
  let found: ReturnType<typeof read>;
  try {
    found = read(config.paths.dbPath);
  } catch {
    return { checks: [{ name: 'Linked AIs', status: 'warn', summary: 'could not be looked up in the database' }], isAnyReady: false };
  }
  const permits = permitsOf(config.dataDir);
  const { ais, stopped } = found;
  const checks = await Promise.all(
    ais.map(async (ai, at): Promise<CliCheck & { isReady?: boolean }> => {
      const name = o.hideNames ? `Linked AI ${at + 1}` : `Linked AI “${ai.name}”`;
      const isCompany = ai.place === 'company';
      const where = o.hideNames ? { 'this-mac': 'On this Mac', 'own-network': 'On another computer', company: 'At a company' }[ai.place] : whereWords(ai);
      const warn = (summary: string): CliCheck => ({ name, status: 'warn', summary, detail: HOW });
      const permit = permits.read(ai.id);
      if (!permit || !agrees({ ai, permit })) return warn('is not linked on this Mac');
      if (ai.settings.testedAt === null) return warn('was not tested yet, so nobody can ask it');
      if (!ai.isOn) return { name, status: 'pass', summary: 'switched off' };
      const state = stopped.get(ai.id);
      if (state === 'open_auth') return warn('needs a new key');
      if (state === 'open_quota') return warn('has no credit left');
      if (isCompany) return { name, status: 'pass', summary: `switched on. ${where}. Not looked at, because it is a company`, isReady: true };
      const problem = await trouble({ ai, permit }, o.hideNames);
      return problem ? warn(problem) : { name, status: 'pass', summary: `answers. ${where}`, isReady: true };
    }),
  );
  const left = permits.ids().filter((id) => !ais.some((ai) => ai.id === id)).length;
  const isOne = left === 1;
  return {
    isAnyReady: checks.some(({ isReady }) => isReady),
    checks: [
      ...checks.map(({ isReady: _, ...check }) => check),
      ...(left === 0
        ? []
        : [{
            name: 'Keys of linked AIs',
            status: 'warn' as const,
            summary: `${left} ${isOne ? 'file in data/linked belongs' : 'files in data/linked belong'} to no linked AI`,
            detail: `${isOne ? 'It' : 'They'} can hold a key. This happens after you went back to an older backup. If you do not need ${isOne ? 'it' : 'them'} any more, delete ${isOne ? 'it' : 'them'}.`,
          }]),
    ],
  };
}
