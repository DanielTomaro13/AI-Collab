import { isBuiltIn, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import { agentsToWaitFor, askedAgents, type MessageForLater, type WaitingMessage } from '../../shared/waiting.js';
import { agentName } from '../../shared/wording.js';
import { joinNames, listAvailableAgents, listByItself, runModeToIntent } from './format.js';
import type { ComposerIntent } from './format.js';
import { mentionsHere } from './linked.js';
import { formatReset } from './usage.js';

/** The agents that are at their limit, and when each is back. Credit at a company does not come back by itself. */
function limits(providers: readonly ProviderHealth[], now = Date.now()): Map<ProviderId, number | null> {
  return new Map(
    providers
      .filter((h) => isBuiltIn(h.provider) && h.circuitState === 'open_quota' && (h.resetsAtMs ?? Infinity) > now)
      .map((h) => [h.provider, h.resetsAtMs]),
  );
}

/** The agents this message could wait for. Empty when none it asks is at its limit. */
export function agentsAtLimit(
  message: Omit<MessageForLater, 'attachments'>,
  providers: ProviderHealth[],
): ProviderId[] {
  const linked = mentionsHere(providers);
  const available = listAvailableAgents(providers);
  // Without a wish of the owner only those count whom the app may take by itself.
  const byItself = listByItself(providers);
  const candidates = askedAgents(message, linked)
    ? available
    : available.filter((id) => isBuiltIn(id) || byItself.includes(id));
  return agentsToWaitFor(message, candidates, limits(providers), linked);
}

/** `Claude and Grok are back (21:52)` */
export function describeReturn(
  agents: readonly ProviderId[],
  providers: readonly ProviderHealth[],
  knownMs: number | null = null,
): string {
  const backAt = limits(providers);
  const untilMs = Math.max(...agents.map((id) => backAt.get(id) ?? 0)) || knownMs;
  const names = joinNames(agents.map((id) => agentName(id)));
  const time = untilMs ? ` (${formatReset(untilMs)})` : '';
  return `${names} ${agents.length === 1 ? 'is' : 'are'} back${time}`;
}

export function describeWaiting(waiting: WaitingMessage, providers: readonly ProviderHealth[]): string {
  return waiting.waitsFor === 'answer'
    ? 'Waits until this answer is done'
    : `Waits until ${describeReturn(waiting.agents, providers, waiting.untilMs)}`;
}

/** The way of working that a message was left with. */
export function intentOf(message: MessageForLater): ComposerIntent {
  if (message.routing === 'auto') return 'auto';
  if (message.mode === 'parallel' && message.selectedAgents?.length === 1) return 'single';
  return runModeToIntent(message.mode ?? 'parallel');
}
