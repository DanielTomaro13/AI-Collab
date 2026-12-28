import type { ProviderId, RouteDecision } from '../../shared/types.js';
import { HIGH_USAGE, type UsageWindow } from '../../shared/usage.js';
import { currentWindows, type UsageReadings } from '../adapters/usage-readings.js';
import { PROVIDER_DISPLAY_NAMES } from './prompts.js';

const MAX_REASON_CHARS = 240;

/** The provider's fullest limit, when it is nearly used up. */
function highWindow(provider: ProviderId, readings: UsageReadings): UsageWindow | null {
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
    ? `${PROVIDER_DISPLAY_NAMES[provider]} has reached its ${limit}`
    : `${PROVIDER_DISPLAY_NAMES[provider]} is at ${Math.floor(used * 100)}% of its ${limit}`;
}

function usualLead(participants: readonly ProviderId[]): ProviderId {
  return participants.includes('claude') ? 'claude' : (participants[0] ?? 'claude');
}

/** Who plans and writes up a team answer: the usual lead, unless its plan is nearly used up and another's is not. */
export function pickLead(participants: readonly ProviderId[], readings: UsageReadings): ProviderId {
  const fresh = participants.filter((id) => highWindow(id, readings) === null);
  return usualLead(fresh.length > 0 ? fresh : participants);
}

/**
 * Adjusts a route to how much of each plan is left, and says so in its reason. Only Auto's own
 * choice of who answers alone is changed; an agent the user selected or named stays.
 */
export function steerByUsage(
  route: RouteDecision,
  opts: {
    prompt: string;
    healthy: readonly ProviderId[];
    readings: UsageReadings;
    /** Picks among the agents that still have room. */
    pick: (candidates: readonly ProviderId[]) => ProviderId;
  },
): RouteDecision {
  const { readings } = opts;

  if (route.outcome === 'team') {
    if (route.resolvedMode !== 'collaborate') return route;
    const usual = usualLead(route.agents);
    const lead = pickLead(route.agents, readings);
    const high = lead === usual ? null : highWindow(usual, readings);
    if (!high) return route;
    const why = `. ${describeHigh(usual, high)}, so ${PROVIDER_DISPLAY_NAMES[lead]} leads`;
    return { ...route, reason: route.reason.replace(/\.$/, '').slice(0, MAX_REASON_CHARS - why.length) + why };
  }

  const chosen = route.agents[0];
  if (route.policy !== 'auto' || route.source === 'mention' || !chosen) return route;
  const high = highWindow(chosen, readings);
  if (!high || new RegExp(`\\b${PROVIDER_DISPLAY_NAMES[chosen]}\\b`, 'i').test(opts.prompt)) return route;
  const candidates = opts.healthy.filter((id) => id !== chosen && highWindow(id, readings) === null);
  if (candidates.length === 0) return route;
  const provider = opts.pick(candidates);
  return {
    ...route,
    provider,
    agents: [provider],
    reason: `${describeHigh(chosen, high)}, so ${PROVIDER_DISPLAY_NAMES[provider]} answers`,
  };
}
