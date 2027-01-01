import { nameAgents } from '../src/shared/wording.js';
import { deletedToo, isClosedOff, isGood, MACHINES_COMMAND, wallWords, whyClosed, type WallCheck } from '../src/shared/machines.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { createLogger } from '../src/server/logger.js';
import { OwnMachines, type OwnMachine } from '../src/server/machines/by-owner.js';
import { inGb, sizeWords, whenWords } from '../src/server/machines/mac-page-workspace-views.js';
import { vmPlaceOf } from '../src/server/machines/places/index.js';
import { PlaceTrouble } from '../src/server/machines/places/types.js';
import { bytesOnDisk } from '../src/server/machines/vm-folder.js';
import { findNamed, showMacPage } from './show-mac-page.js';

const USAGE = `Workspaces: a computer of their own for your AIs, inside this Mac and closed off from it. They can only be set up here, on this Mac.

  ${MACHINES_COMMAND}                               Open the page for them in your browser
  ${MACHINES_COMMAND} -- list                       List them
  ${MACHINES_COMMAND} -- check                      Try again whether they are closed off
  ${MACHINES_COMMAND} -- off <conversation>         Switch the one of a conversation off
  ${MACHINES_COMMAND} -- off all                    Switch all off, so that no AI can use one
  ${MACHINES_COMMAND} -- delete <conversation>      Delete the one of a conversation
  ${MACHINES_COMMAND} -- delete all                 Delete all of them, with everything that was loaded for them
`;
const COMMANDS = ['list', 'check', 'off', 'delete'];

type Named = OwnMachine & { name: string };
/** An AI may have written the title, and a Terminal does what some signs tell it. */
const plain = (title: string): string => title.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trim();
const named = (all: readonly OwnMachine[]): Named[] => all.map((one) => ({ ...one, name: plain(one.title) || 'A conversation without a name' }));

function assertSetUp(own: OwnMachines): void {
  if (own.setup()) return;
  throw new Error(own.isElsewhere()
    ? `Workspaces were set up, but not on this Mac or not in this folder. Make them again: ${MACHINES_COMMAND}`
    : `Workspaces are not set up on this Mac yet. To do that: ${MACHINES_COMMAND}`);
}

const wallLine = (wall: WallCheck | null): string => (wall && isClosedOff(wall) ? `Closed off. Tried ${whenWords(wall.at)}` : whyClosed(wall, { mac: 'this Mac', allow: `allow it on the page: ${MACHINES_COMMAND}` })!);

async function list(own: OwnMachines): Promise<string> {
  if (!own.setup() && !own.isElsewhere()) return `Workspaces are not set up on this Mac yet.\n\n${USAGE}`;
  assertSetUp(own);
  const { isOn, agents, size, wall } = own.setup()!;
  const all = named(await own.list());
  const isTwice = ({ name }: Named): boolean => all.filter((one) => one.name === name).length > 1;
  const about = all.map((one) => {
    const { id, name, isOn: isAwake, bytes, usedAt } = one;
    return `${name}\n  ${isAwake ? 'Switched on now. ' : ''}Takes ${inGb(bytes)}. Last used ${whenWords(usedAt)}${isTwice(one) ? `\n  Its number: ${id}` : ''}`;
  });
  const head = [
    isOn ? `Switched on for ${agents.length > 0 ? nameAgents(agents) : 'nobody'}` : 'Switched off: no AI can use one',
    sizeWords(size),
    wallLine(wall),
    `All of it takes ${inGb(await bytesOnDisk(own.place.folder.dir))} on this Mac`,
  ];
  return `${head.join('\n')}\n\n${about.length > 0 ? about.join('\n\n') : 'No conversation has one yet.'}\n`;
}

/** Gives a code of its own when they are not closed off, so that something else can ask as well. */
async function check(own: OwnMachines): Promise<string> {
  assertSetUp(own);
  const stopper = new AbortController();
  process.stdout.write('This takes about a minute. To stop it, press Ctrl+C.\n\n');
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => stopper.abort());
  try {
    const wall = await own.check(stopper.signal);
    if (!isClosedOff(wall)) process.exitCode = 1;
    const lines = wall.lines.filter(({ found }) => found !== 'not_tried').map((line) => `  ${isGood(line) ? 'ok  ' : 'OPEN'}  ${wallWords(line)}`);
    return `${lines.join('\n')}\n\n${wallLine(wall)}\n`;
  } catch (error) {
    if (stopper.signal.aborted) throw new Error('It was stopped. Nothing has changed.');
    throw error;
  }
}

async function one(own: OwnMachines, wanted: string): Promise<Named> {
  const found = findNamed(named(await own.list()), wanted, 'No conversation has a workspace yet.', `No conversation with a workspace is called "${wanted}". To see all: ${MACHINES_COMMAND} -- list`);
  if (found.length > 1) throw new Error(`${found.length} conversations are called "${wanted}". Give the number instead: ${MACHINES_COMMAND} -- list`);
  return found[0]!;
}

async function off(own: OwnMachines, wanted: string): Promise<string> {
  assertSetUp(own);
  if (wanted === 'all') {
    await own.off();
    return `All workspaces are off, and no AI can use one. What is in them stays. To switch them on again: ${MACHINES_COMMAND}\n`;
  }
  const machine = await one(own, wanted);
  await own.offIn(machine);
  return `The workspace of "${machine.name}" is off. You can switch it on again in the conversation.\n`;
}

/** What else goes with these, behind what goes in any case. */
function goesAlong(all: readonly OwnMachine[]): string {
  const words = deletedToo({ projects: all.flatMap(({ project }) => (project === null ? [] : [plain(project)])), hasMoments: all.some(({ hasMoments }) => hasMoments) });
  return words && ` ${words}`;
}

async function remove(own: OwnMachines, wanted: string, isSure: boolean): Promise<string> {
  if (wanted === 'all') {
    const isLeftover = own.hasLeftover();
    if (!isLeftover) assertSetUp(own);
    const all = await own.list();
    const count = all.length;
    const goes = `${isLeftover ? 'What is still here from before goes, with every workspace in it. ' : count === 0 ? 'No conversation has a workspace. ' : `The ${count === 1 ? 'workspace of one conversation goes' : `workspaces of ${count} conversations go`}, with everything in ${count === 1 ? 'it' : 'them'}.${goesAlong(all)} `}`
      + (own.isShared() ? 'The program and Linux stay, because another AI-Collab on this Mac uses them.' : `The program and Linux go too. Together that is ${inGb(await bytesOnDisk(own.place.folder.dir))}.`);
    if (!isSure) throw new Error(`${goes} This cannot be undone. To do it: ${MACHINES_COMMAND} -- delete all --yes`);
    await own.removeAll();
    return 'Everything was deleted.\n';
  }
  assertSetUp(own);
  const machine = await one(own, wanted);
  if (!isSure) throw new Error(`Everything in the workspace of "${machine.name}" goes.${goesAlong([machine])} This cannot be undone. To do it: ${MACHINES_COMMAND} -- delete "${wanted}" --yes`);
  await own.remove(machine);
  return `The workspace of "${machine.name}" was deleted.\n`;
}

async function main(): Promise<void> {
  const [command, ...all] = process.argv.slice(2);
  if (command !== undefined && !COMMANDS.includes(command)) {
    const wantsHelp = ['-h', '--help', 'help'].includes(command);
    if (!wantsHelp) throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
    return void process.stdout.write(USAGE);
  }
  const isSure = all.includes('--yes');
  const wanted = all.filter((word) => word !== '--yes').join(' ').trim();
  const config = loadConfig();
  const db = new DbClient(config.paths.dbPath);
  try {
    if (command === undefined) return await showMacPage(db, '/workspaces');
    if (config.pretendMachines) throw new Error('Here workspaces are only made up, because AI_COLLAB_PRETEND_WORKSPACES is on.');
    const logger = createLogger('warn', undefined, { stdoutWriter: (line) => process.stderr.write(line) });
    const own = new OwnMachines(db, config, vmPlaceOf(config.paths.machinesDir, config, logger));
    const words = { list: () => list(own), check: () => check(own), off: () => off(own, wanted), delete: () => remove(own, wanted, isSure) }[command];
    process.stdout.write(await words!());
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  if (err instanceof PlaceTrouble && err.cause) process.stderr.write(`What the program said: ${err.cause instanceof Error ? err.cause.message : String(err.cause)}\n`);
  process.exitCode = 1;
});
