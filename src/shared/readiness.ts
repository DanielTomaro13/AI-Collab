import { ERROR_CODES } from './errors.js';
import type { LinkedState } from './linked.js';
import { isBuiltIn, type LeftOut, type ProviderHealth, type ProviderId, type RunMode } from './types.js';
import { agentName, formatMoment, joinNames, nameAgents } from './wording.js';

export function isSetUp(health: ProviderHealth | undefined): boolean {
  if (!health?.enabled) return false;
  if (health.linked) return health.linked.state !== 'off' && health.linked.state !== 'not_here';
  if (health.ready) return true;
  return health.authStatus !== 'missing' && health.lastErrorCode !== ERROR_CODES.CLI_NOT_FOUND;
}

const WHY_LINKED: Partial<Record<LinkedState, LeftOut['why']>> = {
  off: 'off',
  not_here: 'not_here',
  away: 'away',
  key: 'login',
  no_credit: 'limit',
  rest: 'rest',
};

/**
 * What keeps an agent from answering now. Null when it can answer. A linked AI whose computer did not answer the last
 * look can be chosen all the same.
 */
export function whyNotReady(health: ProviderHealth): Omit<LeftOut, 'agent'> | null {
  if (health.enabled && health.ready) return null;
  if (!isBuiltIn(health.provider)) return whyLinkedNotReady(health);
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

function whyLinkedNotReady({ linked }: ProviderHealth): Omit<LeftOut, 'agent'> {
  const { state, untilMs } = linked ?? {};
  return { why: (state && WHY_LINKED[state]) ?? 'gone', ...(untilMs ? { untilMs } : {}) };
}

/** Like `whyNotReady` for whom the app takes by itself: then a computer that does not answer is no choice. */
export const whyNotThere = (health: ProviderHealth): Omit<LeftOut, 'agent'> | null =>
  health.linked?.state === 'away' ? { why: 'away' } : whyNotReady(health);

/** `Claude is at its limit until 9:52 PM`, for a sentence that may go on. */
export function describeNotReady({ agent, why, untilMs }: LeftOut, now = Date.now()): string {
  const name = agentName(agent);
  const until = untilMs ? ` until ${formatMoment(untilMs, now)}` : '';
  switch (why) {
    case 'limit':
      return isBuiltIn(agent) ? `${name} is at its limit${until}` : `${name} has no credit left`;
    case 'rest':
      return `${name} takes a short break${until}`;
    case 'login':
      return `${name} needs a new ${isBuiltIn(agent) ? 'login' : 'key'}`;
    case 'missing':
      return `${name} is not set up on your Mac`;
    case 'broken':
      return `${name} does not start on your Mac`;
    case 'pictures':
      return `${name} cannot look at pictures`;
    case 'paid':
      return isBuiltIn(agent) ? `${name} uses the paid API here` : `${name} may cost money`;
    case 'company':
      return `${name} answers at a company`;
    case 'gone':
      return `${name} is not linked any more`;
    case 'off':
      return `${name} is switched off`;
    case 'not_here':
      return `${name} is not linked on this Mac`;
    case 'away':
      return `${name} does not answer right now`;
    case 'too_small':
      return `${name} is too small for teamwork`;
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

/** Who can answer again first, when somebody only has to wait for that. An empty account does not fill itself. */
export function describeFirstBack(providers: readonly ProviderHealth[], now?: number): string | null {
  const waits = providers.flatMap((health) => {
    const { why, untilMs } = whyNotReady(health) ?? {};
    return untilMs && (why !== 'limit' || isBuiltIn(health.provider)) ? [{ agent: health.provider, untilMs }] : [];
  });
  const [first, second] = waits.sort((a, b) => a.untilMs - b.untilMs);
  if (!first) return null;
  const back = second ? 'is back first, at' : 'is back at';
  return `${agentName(first.agent)} ${back} ${formatMoment(first.untilMs, now)}.`;
}

/** What to do when nobody can answer. Only a login or a missing program takes the owner to the Mac. */
export function describeNoneReady(providers: readonly ProviderHealth[], now?: number): string {
  const firstBack = describeFirstBack(providers, now);
  if (firstBack) return firstBack;
  if (providers.some((p) => isBuiltIn(p.provider) && whyNotReady(p)?.why === 'limit')) return 'Wait until a limit resets, then try again.';
  const named = (why: LeftOut['why'], ofFour: boolean) =>
    providers.filter((p) => isBuiltIn(p.provider) === ofFour && whyNotReady(p)?.why === why).map((p) => p.provider);
  const signedOut = named('login', true);
  if (signedOut.length > 0) return `Log in to ${nameAgents(signedOut, 'or')} on your Mac, then try again.`;
  const newKey = named('login', false);
  if (newKey.length > 0) return `Enter a new key for ${nameAgents(newKey, 'or')} on your Mac with \`npm run ais\`.`;
  const noCredit = named('limit', false);
  if (noCredit.length > 0) return `Top up your account with ${nameAgents(noCredit, 'or')}, then try again.`;
  const there = providers.filter(isSetUp).map((p) => p.provider);
  if (there.length > 0) return `Check ${nameAgents(there, 'or')} on your Mac, then try again.`;
  const off = named('off', false);
  if (off.length > 0) return `Switch on ${nameAgents(off, 'or')} under Your AIs, then try again.`;
  return 'On your Mac, sign in to Claude, Antigravity, Grok or ChatGPT, or link another AI with `npm run ais`.';
}
