import { LEAD_CONTEXT } from '../../shared/linked.js';
import { isBuiltIn, type ProviderId, type RouteDecision } from '../../shared/types.js';
import { HIGH_USAGE, type UsageWindow } from '../../shared/usage.js';
import { agentName } from '../../shared/wording.js';
import type { WorkShare } from '../../shared/workload.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import { currentWindows, type UsageReadings } from '../adapters/usage-readings.js';

const MAX_REASON_CHARS = 240;

/** What decides who gets work: how much of each plan is left, and how much the owner wants each agent to do. */
export interface AgentReadings extends UsageReadings {
  getWorkShare?(provider: ProviderId): WorkShare;
}

const SHARE_ORDER: Record<WorkShare, number> = { more: 0, normal: 1, less: 2 };

/** The provider's fullest limit, when it is nearly used up. */
function highWindow(provider: ProviderId, readings: AgentReadings): UsageWindow | null {
  let fullest: UsageWindow | null = null;
  for (const window of currentWindows(readings.listUsageWindows(provider))) {
    if ((window.utilization ?? 0) > Math.max(HIGH_USAGE, fullest?.utilization ?? 0)) fullest = window;
  }
  return fullest;
}

function describeHigh(provider: ProviderId, window: UsageWindow): string {
  const adjectives: Record<string, string> = { '5 hours': '5-hour', Day: 'daily', Week: 'weekly', Month: 'monthly' };
  const [period = '', ...rest] = window.label.split(', ');
  const limit = [adjectives[period] ?? period, ...rest, 'limit'].join(' ');
  const used = window.utilization ?? 0;
  return used >= 1
    ? `${agentName(provider)} has reached its ${limit}`
    : `${agentName(provider)} is at ${Math.floor(used * 100)}% of its ${limit}`;
}

function chosenShare(provider: ProviderId, readings: AgentReadings): WorkShare {
  return readings.getWorkShare?.(provider) ?? 'normal';
}

/** The share an agent can take now. A plan that is nearly used up weighs more than what the owner chose. */
export function shareOf(provider: ProviderId, readings: AgentReadings): WorkShare {
  return highWindow(provider, readings) ? 'less' : chosenShare(provider, readings);
}

/** Why an agent gets less than the others, for a sentence that goes on with what happens instead. */
export function whyLess(provider: ProviderId, readings: AgentReadings): string {
  const high = highWindow(provider, readings);
  return high ? describeHigh(provider, high) : `${agentName(provider)} is set to do less`;
}

function usualLead(participants: readonly ProviderId[]): ProviderId {
  return participants.includes('claude') ? 'claude' : participants[0]!;
}

/** Lower comes first: agents with room on their plan, then by the owner's choice. */
function rank(provider: ProviderId, readings: AgentReadings): number {
  return (highWindow(provider, readings) ? 10 : 0) + SHARE_ORDER[chosenShare(provider, readings)];
}

/** Those of `agents` that are in `prefer`, or all of them when none is. */
export function preferred(agents: readonly ProviderId[], prefer: readonly ProviderId[] = []): ProviderId[] {
  const first = agents.filter((id) => prefer.includes(id));
  return first.length > 0 ? first : [...agents];
}

/** The agents that should be asked first, in the given order. */
export function firstInLine(agents: readonly ProviderId[], readings: AgentReadings): ProviderId[] {
  const best = Math.min(...agents.map((id) => rank(id, readings)));
  return agents.filter((id) => rank(id, readings) === best);
}

type LinkedLookUp = Pick<AdapterRegistryLike, 'linkedOf'>;

/** Those who may divide the work of a team: the four, and linked AIs that the owner allowed to and that take in enough. */
export function whoMayLead(participants: readonly ProviderId[], adapters: LinkedLookUp): ProviderId[] {
  return participants.filter((id) => {
    if (isBuiltIn(id)) return true;
    const settings = adapters.linkedOf(id)?.settings;
    return settings?.mayLead === true && settings.context >= LEAD_CONTEXT;
  });
}

/**
 * Who plans and writes up a team answer: the usual lead among those of the four that are first in line. Without any of
 * them a linked AI that may lead, a company before an own computer, and whoever takes in most. When nobody may lead it
 * is the one that joins the answers of the others.
 */
export function pickLead(
  participants: readonly ProviderId[],
  readings: AgentReadings,
  adapters?: LinkedLookUp,
): ProviderId {
  const four = participants.filter(isBuiltIn);
  if (four.length > 0) return usualLead(firstInLine(four, readings));
  const able = firstInLine(adapters ? preferred(participants, whoMayLead(participants, adapters)) : participants, readings);
  const size = (id: ProviderId) => adapters?.linkedOf(id)?.settings.context ?? 0;
  const isCompany = (id: ProviderId) => adapters?.linkedOf(id)?.place === 'company';
  return able.sort((a, b) => Number(isCompany(b)) - Number(isCompany(a)) || size(b) - size(a))[0]!;
}

/** Why `ahead` gets something that `behind` would usually get, followed by what it gets. */
function explainChange(
  ahead: ProviderId,
  behind: ProviderId,
  readings: AgentReadings,
  gets: string,
): string {
  const name = agentName(ahead);
  const hasMoreRoom = !highWindow(ahead, readings) && highWindow(behind, readings);
  const isSpared = chosenShare(behind, readings) === 'less' && chosenShare(ahead, readings) !== 'less';
  return hasMoreRoom || isSpared
    ? `${whyLess(behind, readings)}, so ${name} ${gets}`
    : `${name} is set to do more, so it ${gets}`;
}

/** The names of linked AIs can be ordinary words, so only `@` calls them. */
export function isNamed(provider: ProviderId, prompt: string): boolean {
  return isBuiltIn(provider) && new RegExp(`\\b${agentName(provider)}\\b`, 'i').test(prompt);
}

/** Gives a place in Auto's own team to an agent that is further ahead in line than one that has it. */
function swapMembers(
  route: RouteDecision,
  opts: {
    prompt: string;
    healthy: readonly ProviderId[];
    prefer?: readonly ProviderId[];
    readings: AgentReadings;
  },
): { agents: ProviderId[]; why: string | null } {
  const { healthy, prefer = [], readings } = opts;
  const order = (id: ProviderId) => rank(id, readings);
  const kept = { agents: route.agents, why: null };
  if (route.policy !== 'auto' || route.source === 'mention') return kept;
  const [joins] = healthy
    .filter((id) => !route.agents.includes(id))
    .sort((a, b) => order(a) - order(b));
  const [leaves] = route.agents
    .filter((id) => !isNamed(id, opts.prompt))
    .filter((id) => !prefer.includes(id) || (joins && prefer.includes(joins)))
    .sort((a, b) => order(b) - order(a));
  if (!joins || !leaves || order(joins) >= order(leaves)) return kept;

  const members = [...route.agents.filter((id) => id !== leaves), joins];
  const gets = `joins in place of ${agentName(leaves)}`;
  return {
    agents: healthy.filter((id) => members.includes(id)),
    why: explainChange(joins, leaves, readings, gets),
  };
}

/**
 * Adjusts a route to how much of each plan is left and to how much the owner wants each agent to
 * do, and says so in its reason. Only Auto's own choice of who answers is changed; an agent the
 * user selected or named stays.
 */
export function steerByUsage(
  route: RouteDecision,
  opts: {
    prompt: string;
    healthy: readonly ProviderId[];
    /** Agents that are only replaced by one another: see `RoutePromptInput`. */
    prefer?: readonly ProviderId[];
    readings: AgentReadings;
    /** Picks among the agents that can take the work. */
    pick: (candidates: readonly ProviderId[]) => ProviderId;
  },
): RouteDecision {
  const { prefer = [], readings } = opts;

  if (route.outcome === 'team') {
    const { agents, why } = swapMembers(route, opts);
    const reasons = why ? [why] : [];
    if (route.resolvedMode === 'collaborate' && agents.some(isBuiltIn)) {
      const usual = usualLead(agents.filter(isBuiltIn));
      const lead = pickLead(agents, readings);
      if (lead !== usual) reasons.push(explainChange(lead, usual, readings, 'leads'));
    }
    if (reasons.length === 0) return route;
    const added = `. ${reasons.join('. ')}`;
    const reason = route.reason.replace(/\.$/, '').slice(0, MAX_REASON_CHARS - added.length) + added;
    return { ...route, agents, reason };
  }

  const chosen = route.agents[0];
  if (route.policy !== 'auto' || route.source === 'mention' || !chosen) return route;
  if (shareOf(chosen, readings) !== 'less' || isNamed(chosen, opts.prompt)) return route;
  const others = opts.healthy.filter(
    (id) => id !== chosen && (!prefer.includes(chosen) || prefer.includes(id)),
  );
  const willing = others.filter((id) => shareOf(id, readings) !== 'less');
  // Someone who should do less is still better than someone who is about to run out.
  const isHigh = highWindow(chosen, readings) !== null;
  const spare = isHigh ? others.filter((id) => highWindow(id, readings) === null) : [];
  const candidates = willing.length > 0 ? willing : spare;
  if (candidates.length === 0) return route;
  const provider = opts.pick(candidates);
  return {
    ...route,
    provider,
    agents: [provider],
    reason: `${whyLess(chosen, readings)}, so ${agentName(provider)} answers`,
  };
}
