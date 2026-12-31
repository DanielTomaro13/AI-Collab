import fs from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { isClosedOff, isGood, wallWords, whyClosed } from '../src/shared/machines.js';
import { nameAgents } from '../src/shared/wording.js';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import type { AppConfig } from '../src/server/config.js';
import type { DbClient } from '../src/server/db/client.js';
import { createLogger } from '../src/server/logger.js';
import { aisHere, updateWords } from '../src/server/machines/ais-here.js';
import { inGb, whenWords } from '../src/server/machines/mac-page-workspace-views.js';
import { vmPlaceOf } from '../src/server/machines/places/index.js';
import type { VmPlace } from '../src/server/machines/places/vm.js';
import { whyNotHere } from '../src/server/machines/prepare.js';
import { isElsewhere, readSetup, type SetupRecord } from '../src/server/machines/setup.js';
import { otherName } from '../src/server/machines/states.js';
import { MachineStore, type MachineRecord } from '../src/server/machines/store.js';
import { bytesOnDisk, folderProblem } from '../src/server/machines/vm-folder.js';
import type { CliCheck } from './check-clis.js';

const HOW = 'To see to it: npm run workspaces';
const NAME = 'Workspaces';
const DAY_MS = 24 * 60 * 60_000;

/** Null: nobody has set anything up here. */
function read(config: AppConfig): { setup: SetupRecord | null; isElsewhere: boolean; machines: MachineRecord[] } | null {
  if (!fs.existsSync(config.paths.dbPath)) return null;
  const db = new DatabaseSync(config.paths.dbPath, { readOnly: true });
  try {
    // Missing before the database was upgraded.
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'machine_setup'`).get()) return null;
    const reader = {
      get: <T>(sql: string, ...given: SQLInputValue[]) => db.prepare(sql).get(...given) as T | undefined,
      all: <T>(sql: string, ...given: SQLInputValue[]) => db.prepare(sql).all(...given) as T[],
    } as unknown as DbClient;
    return { setup: readSetup(reader, config), isElsewhere: isElsewhere(reader, config), machines: new MachineStore(reader).list() };
  } finally {
    db.close();
  }
}

/**
 * Lines about the workspaces. None while nothing is set up. It starts nothing and tries nothing: for that there is
 * `npm run workspaces -- check`. Names of conversations are not in it, so the report can be shown to others.
 */
export async function checkWorkspaces(config: AppConfig, registry: AdapterRegistry, o: { place?: VmPlace } = {}): Promise<CliCheck[]> {
  if (config.pretendMachines) return [];
  const pass = (name: string, summary: string, detail?: string): CliCheck => ({ name, status: 'pass', summary, ...(detail ? { detail } : {}) });
  const warn = (name: string, summary: string, detail = HOW): CliCheck => ({ name, status: 'warn', summary, detail });
  let known: ReturnType<typeof read>;
  try {
    known = read(config);
  } catch {
    return [warn(NAME, 'could not be looked up in the database')];
  }
  if (!known) return [];
  if (known.isElsewhere) return [warn(NAME, 'were set up, but not on this Mac or not in this folder, so nobody can use one', 'Make them again: npm run workspaces')];
  const { setup, machines } = known;
  if (!setup) return [];

  const logger = createLogger('error', undefined, { stdoutWriter: (line) => process.stderr.write(line) });
  const place = o.place ?? vmPlaceOf(setup.home, config, logger);
  const stands = await stand(place, setup);
  const checks = [stands.problem ? warn(NAME, stands.problem, stands.detail) : pass(NAME, stands.words)];

  const prepared = place.prepared();
  if (prepared?.secondLock === 'on') checks.push(pass('Workspaces, second lock', 'is around them'));
  if (prepared?.secondLock === 'missing') {
    checks.push(warn('Workspaces, second lock', 'is not around them: macOS did not let the program start in there', `They work without it, and the first lock stays. What was said: ${prepared.said ?? 'nothing'}`));
  }

  const old = (await aisHere(config, registry)).flatMap(({ id, can }) => (can === 'too_old' && setup.agents.includes(id) ? [id] : []));
  if (old.length > 0) checks.push(warn('Workspaces, AIs', 'one of the AIs that may use them has a program that is too old', updateWords(old)!));

  if (!place.isReady()) return checks;
  try {
    const own = (await place.list()).filter(({ ref }) => ref.includes(setup.tag));
    const refs = own.map(({ ref }) => ref);
    // After a restore the app finds one under another name, which it got by going back since the backup.
    const known = new Set(machines.map((one) => otherName(one, refs) ?? one.ref));
    const unknown = refs.filter((ref) => !known.has(ref)).length;
    const bytes = inGb(await bytesOnDisk(place.folder.dir));
    const used = own.length - unknown;
    checks.push(pass('Workspaces, space', `${used === 0 ? 'no conversation has' : used === 1 ? 'one conversation has' : `${used} conversations have`} one. All of it takes ${bytes}`));
    if (unknown > 0) {
      checks.push(warn('Workspaces, left over', `${unknown} ${unknown === 1 ? 'belongs' : 'belong'} to no conversation`,
        setup.isOn ? 'The next start of AI-Collab deletes what is left over.' : 'This happens after you went back to an older backup. Once workspaces are switched on again, the next start of AI-Collab deletes what is left over.'));
    }
  } catch {
    checks.push(warn('Workspaces, program', 'does not answer', 'Prepare it again on the page: npm run workspaces'));
  }
  return checks;
}

/** What there is to say first: whether one could start now. */
async function stand(place: VmPlace, setup: SetupRecord): Promise<{ words: string; problem?: string; detail?: string }> {
  const who = setup.agents.length > 0 ? nameAgents(setup.agents) : 'nobody';
  const wall = setup.wall;
  const words = !setup.isOn ? 'switched off' : `switched on for ${who}. Closed off, tried ${wall ? whenWords(wall.at) : 'never'}`;
  const trouble = (problem: string, detail = HOW) => ({ words, problem, detail });
  const check = await place.check();
  if (!check.isPossible) return trouble('are not possible now', whyNotHere(check));
  const folder = folderProblem(place.folder);
  if (folder) return trouble('cannot use their folder', folder);
  if (!setup.isOn) return { words };
  if (!place.isReady()) return trouble('need their program again', 'It is missing, or this version of AI-Collab wants a newer one. Get it on the page: npm run workspaces');
  const { isAllowed, lookedAt } = await place.lookAtVersion();
  if (!isAllowed) return trouble('stay closed, because their program may not be used any more', 'A newer one comes with the newest AI-Collab: git pull, and then npm run deploy:mac');
  if (!isClosedOff(wall)) {
    // Without the addresses of the home network, because others may read this.
    const lines = (wall?.lines ?? []).map((line) => ({ ...line, tried: undefined }));
    const open = lines.filter((line) => line.found === 'open' && !isGood(line)).map((line) => wallWords(line));
    return trouble('stay closed', [...new Set([whyClosed(wall && { ...wall, lines }, { mac: 'this Mac', allow: '' }), ...open, HOW])].join('\n'));
  }
  if (lookedAt === null) return { words: `${words}. Nobody could look yet whether their program is still allowed` };
  // It was asked again just now, so the file cannot be reached.
  const isOld = Date.now() - lookedAt > DAY_MS;
  return { words: isOld ? `${words}. Whether their program is still allowed was last looked up ${whenWords(lookedAt)}, and cannot be now` : words };
}
