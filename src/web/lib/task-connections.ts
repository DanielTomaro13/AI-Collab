import { sayNoRoom } from '../../shared/connection-words.js';
import { isToolOn, type ConnectionsOverview, type ConnectionView, type TaskYes } from '../../shared/connections.js';
import type { LackingConnection, ScheduledTask } from '../../shared/schedules.js';
import type { ProviderId } from '../../shared/types.js';
import { joinNames, nameAgents } from '../../shared/wording.js';
import { blockOf, describeState, describeTooMany, describeUnable, describeWithout } from './connections.js';
import { isUsable } from './use-connections.js';

/* What a scheduled task may use of the connections while nobody is there, in words for the owner. */

type Uses = TaskYes['uses'][number];
type Choice = Pick<ScheduledTask, 'connections' | 'projectId' | 'web'>;

/** Nobody is there to be asked, so a task gets only what runs without asking. */
const freeTools = ({ tools }: Pick<ConnectionView, 'tools'>) => tools.filter((tool) => tool.rule === 'free' && isToolOn(tool));

/** Why a task cannot use this one, or null. */
export function whyNotForTask(connection: ConnectionView): string | null {
  if (!isUsable(connection)) return describeState(connection);
  if (connection.agents.length === 0) return 'No agent may use it. That is set on your Mac.';
  return freeTools(connection).length === 0 ? 'All of it asks you first, and nobody is there to say yes.' : null;
}

/** Chosen or taken off. A task without any does not know the word. */
export function withConnections<T extends Choice>(task: T, ids: readonly string[]): T {
  const { connections: _before, ...rest } = task;
  return (ids.length > 0 ? { ...rest, connections: [...new Set(ids)].sort() } : rest) as T;
}

export interface ConnectionRow {
  id: string;
  name: string;
  hint: string;
  isOn: boolean;
  /** Something is missing, so it can only be taken off. */
  isMissing: boolean;
}

export interface TaskConnections {
  rows: ConnectionRow[];
  /** What is good to know about the chosen ones. */
  notes: string[];
  /** Why the task could not run like this. */
  problem: string | null;
  /** Something that is connected has nothing for a task, and that is chosen on the Mac. */
  isForMac: boolean;
}

/**
 * The place in the sheet of a task. No rows: nothing is connected that could be of use, so nothing is said about it.
 * `before` are those that it uses already.
 */
export function connectionsOfTask(task: Choice, overview: ConnectionsOverview, agents: readonly ProviderId[], before: readonly string[] = []): TaskConnections {
  const ids = task.connections ?? [];
  const known = overview.connections.filter((one) => isUsable(one) || ids.includes(one.id));
  const gone = ids.filter((id) => !known.some((one) => one.id === id));
  const rows: ConnectionRow[] = [
    ...known.map((one) => {
      const why = whyNotForTask(one);
      return { id: one.id, name: one.name, hint: why ?? sayUses(useOf(one), FEW).join(' '), isOn: ids.includes(one.id), isMissing: why !== null };
    }),
    ...gone.map((id) => ({ id, name: 'A connection', hint: 'It is not there any more.', isOn: true, isMissing: true })),
  ];
  const chosen = known.filter((one) => ids.includes(one.id));
  const canAll = agents.filter((agent) => chosen.every((one) => blockOf(agent, one, overview) === null));
  const names = joinNames(chosen.map(({ name }) => name));
  const missing = rows.filter((row) => row.isOn && row.isMissing);
  let problem: string | null = null;
  if (missing.length > 0) {
    const wayOut = missing.every(({ id }) => gone.includes(id)) ? 'Switch that off here.' : 'Put that right on your Mac, or switch it off here.';
    problem = `It cannot use ${joinNames(missing.map(({ name, id }) => (gone.includes(id) ? 'a connection that is gone' : name)))} now. ${wayOut}`;
  } else if (chosen.length > 0 && canAll.length === 0) {
    problem = chosen.length > 1 ? `None of its agents can use ${names} together. Take one off, or choose other agents.` : `None of its agents can use ${names}. Choose other agents.`;
  } else if (chosen.some(({ id }) => !before.includes(id))) {
    // They are switched on in its conversation with all of their tools, also with those that a task does not get.
    problem = sayNoRoom(chosen);
  }
  const isLess = canAll.length > 0 && canAll.length < agents.length;
  const tooMany = describeTooMany(chosen.map((one) => ({ ...one, tools: freeTools(one) })));
  return {
    rows,
    notes:
      chosen.length === 0
        ? []
        : [
            ...chosen.flatMap((one) => describeWithout(one, agents, overview)),
            ...describeUnable(agents, overview),
            ...(isLess ? [`So only ${nameAgents(canAll)} can do this task.`] : []),
            ...(tooMany ? [tooMany] : []),
          ],
    problem,
    isForMac: known.some((one) => isUsable(one) && freeTools(one).length === 0),
  };
}

/** What the chosen ones would do, as this device knows it. The Mac says it once more before the yes. */
export function usesOf({ connections: ids = [] }: Choice, overview: ConnectionsOverview | null): Uses[] {
  return (overview?.connections ?? [])
    .filter(({ id }) => ids.includes(id))
    .map(useOf);
}

function useOf(connection: ConnectionView): Uses {
  const titles = (looks: boolean) => freeTools(connection).filter((tool) => tool.looks === looks).map(({ title }) => title);
  return { name: connection.name, looks: titles(true), changes: titles(false) };
}

/** So many tools of each kind are named at a switch. The question before the yes names all of them. */
const FEW = 6;

/** `most`: so many names of each kind. The rest is only counted. */
export function sayUses({ looks, changes }: Pick<Uses, 'looks' | 'changes'>, most = Infinity): string[] {
  const list = (titles: readonly string[]) => {
    const rest = titles.length - most;
    return rest > 1 ? `${titles.slice(0, most).join(', ')} and ${rest} more` : titles.join(', ');
  };
  return [
    ...(looks.length > 0 ? [`It may look up: ${list(looks)}.`] : []),
    ...(changes.length > 0 ? [`It may ${looks.length > 0 ? 'also ' : ''}do without asking: ${list(changes)}.`] : []),
  ];
}

export const REST_IS_LEFT_OUT = 'Whatever else would need your yes is left out, and the result says so.';

/**
 * What can travel from one place to another, because nobody is asked in between. Also what is looked up is a text that
 * goes out. Null with one connection alone.
 */
export function sayMixing({ uses, web, folder }: Pick<TaskYes, 'web' | 'folder'> & { uses: readonly Pick<Uses, 'name'>[] }): string | null {
  const names = uses.map(({ name }) => name);
  const [first, second] = names;
  if (!first || (names.length === 1 && !web && folder === null)) return null;
  if (second && names.length === 2 && !web && folder === null) return `What it reads in ${first} can end up in ${second}, and the other way round.`;
  if (names.length === 1 && !web) return `What it reads in the folder “${folder}” can end up in ${first}.`;
  if (names.length === 1 && folder === null) return `What it reads in ${first} can end up in web searches, and what it finds on the web can end up in ${first}.`;
  const from = [...names.map((name) => `in ${name}`), ...(folder === null ? [] : [`in the folder “${folder}”`]), ...(web ? ['on the web'] : [])];
  return `What it reads ${joinNames(from, 'or')} can end up ${joinNames([...names.map((name) => `in ${name}`), ...(web ? ['in web searches'] : [])], 'or')}.`;
}

/** What is wrong with one or several of them, in this order. */
const LACK_WORDS: Record<LackingConnection['why'], (what: string, isOne: boolean) => string> = {
  off: (what, isOne) => `${what} ${isOne ? 'is' : 'are'} switched off now`,
  off_here: (what, isOne) => `${what} ${isOne ? 'is' : 'are'} switched off in its conversation`,
  sign_in: (what, isOne) => `${what} ${isOne ? 'needs' : 'need'} your sign-in on the Mac`,
  asks: (what, isOne) => `${what} ${isOne ? 'has' : 'have'} nothing that runs without asking`,
  no_agent: (what, isOne) => `none of its agents can use ${what}${isOne ? '' : ' together'}`,
  gone: (what, isOne) => `${what} ${isOne ? 'is' : 'are'} not there any more`,
};
const LACK_ORDER = Object.keys(LACK_WORDS) as LackingConnection['why'][];

/** `Notes and a connection` */
function nameLacking(lacks: readonly LackingConnection[]): string {
  const names = lacks.flatMap(({ name }) => name ?? []);
  const gone = lacks.length - names.length;
  return joinNames([...names, ...(gone > 0 ? [gone === 1 ? 'a connection' : `${gone} connections`] : [])]);
}

/** Why a task cannot run: `Notes is switched off now, and Tracker needs your sign-in on the Mac` */
export function sayLacks(lacks: readonly LackingConnection[]): string {
  const each = LACK_ORDER.map((why) => lacks.filter((one) => one.why === why)).filter((those) => those.length > 0);
  return each.map((those) => LACK_WORDS[those[0]!.why](nameLacking(those), those.length === 1)).join(', and ');
}

/** The reason of a task that was paused for it, in a whole sentence. */
export function sayNeeds(lacks: readonly LackingConnection[]): string {
  const [first] = lacks;
  const isOne = lacks.length === 1;
  if (!first || lacks.some(({ why }) => why !== first.why)) return `This task cannot run: ${sayLacks(lacks)}.`;
  const them = isOne ? 'it' : first.why === 'no_agent' ? 'them' : 'they';
  return `This task needs ${nameLacking(lacks)}, and ${LACK_WORDS[first.why](them, isOne)}.`;
}

/** Whether what was signed for is still what stands there. */
export const isSameYes = (a: TaskYes, b: TaskYes): boolean =>
  JSON.stringify([a.uses, a.web, a.folder]) === JSON.stringify([b.uses, b.web, b.folder]);

/** For the conversation of a task, where the switches count for what the owner asks there. */
export function sayTaskHere({ title, connections: ids = [] }: Pick<ScheduledTask, 'title' | 'connections'>, on: readonly Pick<ConnectionView, 'id' | 'name'>[]): string[] {
  const used = on.filter(({ id }) => ids.includes(id)).map(({ name }) => name);
  const others = on.filter(({ id }) => !ids.includes(id)).map(({ name }) => name);
  return [
    ...(used.length > 0
      ? [`“${title}” uses ${joinNames(used)} at its times, and only for what you said yes to there. Switched off here, the task pauses the next time.`]
      : []),
    ...(others.length > 0 ? [`“${title}” does not use ${joinNames(others)}. You choose that where you change the task.`] : []),
  ];
}
