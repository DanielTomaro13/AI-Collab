import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { agentsToWaitFor, type MessageForLater, type WaitingMessage } from '../../shared/waiting.js';
import { agentName } from '../../shared/wording.js';
import { joinNames, listAvailableAgents, runModeToIntent } from './format.js';
import type { ComposerIntent } from './format.js';
import { formatReset } from './usage.js';

/** The agents that are at their limit, and when each is back. */
function limits(providers: readonly ProviderHealth[], now = Date.now()): Map<ProviderId, number | null> {
  return new Map(
    providers
      .filter((h) => h.circuitState === 'open_quota' && (h.resetsAtMs ?? Infinity) > now)
      .map((h) => [h.provider, h.resetsAtMs]),
  );
}

/** The agents this message could wait for. Empty when none it asks is at its limit. */
export function agentsAtLimit(
  message: Omit<MessageForLater, 'attachments'>,
  providers: ProviderHealth[],
): ProviderId[] {
  return agentsToWaitFor(message, listAvailableAgents(providers), limits(providers));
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
