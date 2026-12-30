import { ERROR_CODES } from './errors.js';
import type { LeftOut, ProviderHealth, ProviderId, RunMode } from './types.js';
import { PROVIDER_DISPLAY_NAMES, formatMoment, joinNames, nameAgents } from './wording.js';

export function isSetUp(health: ProviderHealth | undefined): boolean {
  if (!health?.enabled) return false;
  if (health.ready) return true;
  return health.authStatus !== 'missing' && health.lastErrorCode !== ERROR_CODES.CLI_NOT_FOUND;
}

/** What keeps an agent from answering now. Null when it can answer. */
export function whyNotReady(health: ProviderHealth): Omit<LeftOut, 'agent'> | null {
  if (health.enabled && health.ready) return null;
  if (health.circuitState === 'open_quota') {
    return { why: 'limit', untilMs: health.resetsAtMs ?? health.cooldownUntilMs ?? undefined };
  }
  if (health.circuitState === 'open_auth' || health.authStatus === 'expired') return { why: 'login' };
  if (!isSetUp(health)) return { why: 'missing' };
  if (health.circuitState === 'open_infra') {
    return { why: 'rest', untilMs: health.cooldownUntilMs ?? undefined };
  }
  return { why: 'broken' };
}

/** `Claude is at its limit until 9:52 PM`, for a sentence that may go on. */
export function describeNotReady({ agent, why, untilMs }: LeftOut, now = Date.now()): string {
  const name = PROVIDER_DISPLAY_NAMES[agent];
  const until = untilMs ? ` until ${formatMoment(untilMs, now)}` : '';
  switch (why) {
    case 'limit':
      return `${name} is at its limit${until}`;
    case 'rest':
      return `${name} takes a short break${until}`;
    case 'login':
      return `${name} needs a new login`;
    case 'missing':
      return `${name} is not set up on your Mac`;
    case 'broken':
      return `${name} does not start on your Mac`;
    case 'pictures':
      return `${name} cannot look at pictures`;
    case 'paid':
      return `${name} uses the paid API here`;
  }
}

function describeStandIn({ standIns = [] }: LeftOut): string {
  if (standIns.length === 0) return '';
  return `, so ${nameAgents(standIns)} ${standIns.length === 1 ? 'does' : 'do'} its part`;
}

/** Who was asked for but does not take part, and who does the work without them. */
export function describeLeftOut(
  leftOut: readonly LeftOut[],
  agents: readonly ProviderId[],
  mode: RunMode,
  now?: number,
): string {
  if (leftOut.some((one) => one.standIns?.length)) {
    return leftOut.map((one) => `${describeNotReady(one, now)}${describeStandIn(one)}.`).join(' ');
  }
  const works = mode === 'collaborate' ? 'does the work alone' : 'answers alone';
  const then = agents.length === 1 ? `${nameAgents(agents)} ${works}` : `only ${nameAgents(agents)} take part`;
  return `${joinNames(leftOut.map((one) => describeNotReady(one, now)))}, so ${then}.`;
}

/** Who can answer again first, when somebody only has to wait for that. */
export function describeFirstBack(providers: readonly ProviderHealth[], now?: number): string | null {
  const waits = providers.flatMap((health) => {
    const untilMs = whyNotReady(health)?.untilMs;
    return untilMs ? [{ agent: health.provider, untilMs }] : [];
  });
  const [first, second] = waits.sort((a, b) => a.untilMs - b.untilMs);
  if (!first) return null;
  const back = second ? 'is back first, at' : 'is back at';
  return `${PROVIDER_DISPLAY_NAMES[first.agent]} ${back} ${formatMoment(first.untilMs, now)}.`;
}

/** What to do when nobody can answer. Only a login or a missing program takes the owner to the Mac. */
export function describeNoneReady(providers: readonly ProviderHealth[], now?: number): string {
  const firstBack = describeFirstBack(providers, now);
  if (firstBack) return firstBack;
  if (providers.some((p) => whyNotReady(p)?.why === 'limit')) return 'Wait until a limit resets, then try again.';
  const signedOut = providers.filter((p) => whyNotReady(p)?.why === 'login').map((p) => p.provider);
  if (signedOut.length > 0) return `Log in to ${nameAgents(signedOut, 'or')} on your Mac, then try again.`;
  const there = providers.filter(isSetUp).map((p) => p.provider);
  return there.length > 0
    ? `Check ${nameAgents(there, 'or')} on your Mac, then try again.`
    : 'Set one up on your Mac, then try again.';
}
