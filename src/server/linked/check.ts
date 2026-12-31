import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { isBuiltIn, type ProviderId } from '../../shared/types.js';
import { agentName, hasName, nameAgents } from '../../shared/wording.js';
import type { AdapterRegistryLike } from '../adapters/types.js';

/** What to do about one that was removed. */
export const LINK_AGAIN = 'Link it again on your Mac with `npm run ais`, or ask another agent.';

/** Whoever links an AI again gives it the same name, and does not think of it as another one. */
function linkedAgain(adapters: Pick<AdapterRegistryLike, 'has' | 'linkedMentions'>, gone: ProviderId): string | null {
  const now = adapters.linkedMentions().find(({ id }) => adapters.has(id) && agentName(id) === agentName(gone));
  return now ? `You removed that ${agentName(gone)}. The one that is linked now is @${now.short}.` : null;
}

/**
 * Refuses ids of AIs that are not linked, before anything is saved or asked: a phone can send an old one. `then` says
 * what that means, such as "Nobody was asked."
 */
export function assertLinked(
  adapters: Pick<AdapterRegistryLike, 'has' | 'linkedMentions'>,
  ids: Iterable<ProviderId | null | undefined>,
  then = '',
): void {
  const gone = [...new Set(ids)].filter((id): id is ProviderId => Boolean(id) && !isBuiltIn(id!) && !adapters.has(id!));
  if (gone.length === 0) return;
  const known = gone.filter(hasName);
  const who = known.length === 0 ? 'This AI is' : `${nameAgents(known)} ${known.length === 1 ? 'is' : 'are'}`;
  const again = known.length === 1 ? linkedAgain(adapters, known[0]!) : null;
  throw new AppError({
    code: ERROR_CODES.AI_NOT_LINKED,
    message: `${again ?? `${who} not linked any more.`} ${then}`.trim(),
    ...(again ? {} : { actionHint: LINK_AGAIN }),
    provider: gone[0],
    status: 422,
  });
}

/** For those that were called with `@`. One that is switched off is refused too, so that nobody else answers for it. */
export function assertCalled(
  adapters: Pick<AdapterRegistryLike, 'has' | 'linkedOf' | 'linkedMentions'>,
  ids: readonly ProviderId[] | null,
  then = 'Nobody was asked.',
): void {
  if (!ids) return;
  assertLinked(adapters, ids, then);
  const off = ids.filter((id) => adapters.linkedOf(id)?.isOn === false);
  if (off.length === 0) return;
  throw new AppError({
    code: ERROR_CODES.AI_NOT_LINKED,
    message: `${nameAgents(off)} ${off.length === 1 ? 'is' : 'are'} switched off. ${then}`.trim(),
    actionHint: 'Switch it on under Your AIs.',
    provider: off[0],
    status: 422,
  });
}
