import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { joinNames, listReadyProviders, type ComposerIntent } from './format.js';

const names = (ids: ProviderId[], word: 'and' | 'or' = 'and') =>
  joinNames(ids.map((id) => agentName(id)), word);

function canLookAtPictures(id: ProviderId, providers: ProviderHealth[]): boolean {
  const health = providers.find((p) => p.provider === id);
  return Boolean(health?.capabilities.supportsImages || health?.hasApiFallback);
}

/** Which of the chosen agents can look at pictures, and who else is ready and could. */
export function whoCanLook(
  agents: ProviderId[],
  providers: ProviderHealth[]
): { chosen: ProviderId[]; others: ProviderId[] } {
  const able = (ids: ProviderId[]) => ids.filter((id) => canLookAtPictures(id, providers));
  return {
    chosen: able(agents),
    others: able(listReadyProviders(providers)).filter((id) => !agents.includes(id)),
  };
}

/**
 * What the owner should know before pictures go to these agents, or null.
 *
 * The Mac decides the same way: an agent that cannot look at pictures is left out of the run, unless
 * it has a paid API that can. In a relay only the first step gets the pictures.
 */
export function pictureNote(
  intent: ComposerIntent,
  agents: ProviderId[],
  providers: ProviderHealth[]
): string | null {
  const healthOf = (id: ProviderId) => providers.find((p) => p.provider === id);
  const canLook = (id: ProviderId) => canLookAtPictures(id, providers);

  const known = agents.filter(healthOf);
  const able = known.filter(canLook);
  const blind = known.filter((id) => !canLook(id));
  if (known.length === 0) return null;

  if (able.length === 0) {
    const others = listReadyProviders(providers).filter(canLook);
    return `${names(blind)} cannot look at pictures, so this message cannot be sent. ${
      others.length > 0
        ? `Choose ${names(others, 'or')}, or take the pictures out.`
        : 'Take the pictures out first.'
    }`;
  }

  const paid = able.filter((id) => !healthOf(id)?.capabilities.supportsImages);
  const cost =
    paid.length > 0
      ? `${names(paid)} ${paid.length > 1 ? 'look' : 'looks'} at pictures through a paid API, which costs money.`
      : '';

  let leftOut = '';
  if (blind.length > 0 && intent !== 'auto') {
    if (able.length === 1) {
      leftOut = `${names(blind)} cannot look at pictures, so only ${names(able)} will answer.`;
    } else if (intent !== 'relay') {
      leftOut = `${names(blind)} cannot look at pictures and will not take part this time.`;
    } else if (blind.includes(known[0]!)) {
      leftOut = `${names([known[0]!])} starts but cannot look at pictures. Let another agent start.`;
    }
  }
  return [leftOut, cost].filter(Boolean).join(' ') || null;
}
