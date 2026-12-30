import type { ConnectionsOverview, ConnectionView, ToolView } from '../../shared/connections.js';
import { sayNews } from '../../shared/connection-words.js';
import { isToolOn, TOOL_LIMITS } from '../../shared/connections.js';
import type { Wish } from '../../shared/library.js';
import { linkedOnes } from '../../shared/linked.js';
import { isBuiltIn, type ProviderId } from '../../shared/types.js';
import { agentName, joinNames, nameAgents } from '../../shared/wording.js';
import type { AccessBlock } from './access.js';
import { isUsable } from './use-connections.js';

/* What is connected and who may use it, in words. */

/** What the owner types on the Mac to connect something, or to allow more. */
export const CONNECT_COMMAND = 'npm run connections';

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** `Ready`, or what is missing before agents can use it. */
export function describeState({ isOn, problem, name }: Pick<ConnectionView, 'isOn' | 'problem' | 'name'>): string {
  if (problem?.kind === 'not_finished') return 'Not finished yet. Go on with it on your Mac.';
  if (!isOn) return 'Switched off';
  switch (problem?.kind) {
    case undefined:
      return 'Ready';
    case 'sign_in':
      return 'Needs your sign-in on the Mac';
    case 'no_sandbox':
      return 'Programs need the protection of macOS, and it does not work here.';
    case 'refused':
      return `${name} did not let the app in the last time.`;
    case 'old_form':
      return `${name} speaks a form that this app does not know.`;
    case 'away':
      return 'Could not be reached the last time';
  }
}

/** `9 of 14 tools on, 5 run without asking` */
export function describeTools({ tools }: Pick<ConnectionView, 'tools'>): string {
  const on = tools.filter(isToolOn);
  if (tools.length === 0) return 'No tools';
  const free = on.filter(({ rule }) => rule === 'free').length;
  const words = on.length === tools.length ? `${count(on.length, 'tool')} on` : `${on.length} of ${count(tools.length, 'tool')} on`;
  if (free === 0) return words;
  return `${words}, ${free === on.length ? 'all' : free} ${free === 1 && on.length > 1 ? 'runs' : 'run'} without asking`;
}

/** What waits for a look on the Mac. */
export const describeNews = ({ name, tools }: Pick<ConnectionView, 'name' | 'tools'>): string | null => sayNews(name, tools, ' on your Mac');

/** What the owner let run without asking in this conversation, and how to take that back. */
export function describeAlways({ name, alwaysHere = [] }: Pick<ConnectionView, 'name' | 'alwaysHere'>): string[] {
  if (alwaysHere.length === 0) return [];
  const one = alwaysHere.length === 1;
  return [
    `You said “Always in this conversation” to ${joinNames([...alwaysHere])}, so ${one ? 'it runs' : 'they run'} here without asking. To be asked again, switch ${name} off and on.`,
  ];
}

/** When an agent asks before it uses this one, by the rules that were set on the Mac. */
export function describeAsking({ tools: all, alwaysHere = [] }: Pick<ConnectionView, 'tools' | 'alwaysHere'>): string {
  const tools = all.map((tool): ToolView => (tool.rule === 'ask' && alwaysHere.includes(tool.title) ? { ...tool, rule: 'free' } : tool));
  const on = tools.filter(isToolOn);
  const changing = on.filter(({ looks }) => !looks);
  if (on.length === 0) return 'all its tools are off';
  if (changing.some(({ rule }) => rule === 'free')) return 'may change some things without asking';
  if (on.every(({ rule }) => rule === 'ask')) return 'asks you every time';
  if (changing.length === 0) return on.some(({ rule }) => rule === 'ask') ? 'only looks things up, and asks for some of it' : 'only looks things up';
  return 'asks you before it changes something';
}

/** Why some of the agents that answer next do not get it, one sentence for each reason. */
export function describeWithout(connection: ConnectionView, asked: readonly ProviderId[], overview: ConnectionsOverview): string[] {
  const cannot = asked.filter((id) => overview.agents[id] === 'yes' && !connection.agents.includes(id));
  return cannot.length === 0 ? [] : [`${nameAgents(cannot)} cannot use ${connection.name}. That is set on your Mac.`];
}

/** Agents that cannot use any connection at all. */
export function describeUnable(asked: readonly ProviderId[], overview: ConnectionsOverview): string[] {
  const old = asked.filter((id) => overview.agents[id] === 'too_old');
  const paid = asked.filter((id) => isBuiltIn(id) && overview.agents[id] === 'not_here');
  const linked = linkedOnes(asked);
  return [
    ...(old.length > 0 ? [`Update ${nameAgents(old)} on your Mac to use connections.`] : []),
    ...paid.map((id) => `${agentName(id)} answers over the paid API here, so it cannot use connections.`),
    ...(linked.length > 0 ? [`${nameAgents(linked)} cannot use connections.`] : []),
  ];
}

/** Why an agent does not get one that is on, in the list of what each agent gets. */
export function blockOf(agent: ProviderId, connection: ConnectionView, overview: ConnectionsOverview): AccessBlock {
  if (!isBuiltIn(agent)) return 'linked';
  if (overview.agents[agent] === 'too_old') return 'too_old';
  if (overview.agents[agent] !== 'yes') return 'paid';
  return connection.agents.includes(agent) ? null : 'mac';
}

/** Whether an agent may use every connection that something of the library needs. */
export const canUseNeeded = (agent: ProviderId, needs: readonly Wish[], overview: ConnectionsOverview): boolean =>
  needs
    .filter((need) => need.startsWith('connection:'))
    .every((need) => overview.connections.some((one) => need === `connection:${one.service}` && isUsable(one) && blockOf(agent, one, overview) === null));

/** Said from a number of tools on that makes answers worse and longer. */
export function describeTooMany(on: readonly ConnectionView[]): string | null {
  const tools = on.reduce((sum, one) => sum + one.tools.filter(isToolOn).length, 0);
  if (tools <= TOOL_LIMITS.hintAt) return null;
  return `That is ${tools} tools. Agents choose better with fewer, and every answer uses more of your plan.`;
}

/** Names of what an agent may use at most. */
export const namesFor = (agent: ProviderId, overview: ConnectionsOverview): string[] =>
  overview.connections.filter((one) => isUsable(one) && one.agents.includes(agent)).map(({ name }) => name);
