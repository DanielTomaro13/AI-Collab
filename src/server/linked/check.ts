import { AppError, ERROR_CODES, getActionHint } from '../../shared/errors.js';
import { isBuiltIn, type ProviderId } from '../../shared/types.js';
import { hasName, nameAgents } from '../../shared/wording.js';
import type { AdapterRegistryLike } from '../adapters/types.js';

/**
 * Refuses ids of AIs that are not linked, before anything is saved or asked: a phone can send an old one. `then` says
 * what that means, such as "Nobody was asked."
 */
export function assertLinked(
  adapters: Pick<AdapterRegistryLike, 'has'>,
  ids: Iterable<ProviderId | null | undefined>,
  then = '',
): void {
  const gone = [...new Set(ids)].filter((id): id is ProviderId => Boolean(id) && !isBuiltIn(id!) && !adapters.has(id!));
  if (gone.length === 0) return;
  const known = gone.filter(hasName);
  const who = known.length === 0 ? 'This AI is' : `${nameAgents(known)} ${known.length === 1 ? 'is' : 'are'}`;
  throw new AppError({
    code: ERROR_CODES.AI_NOT_LINKED,
    message: `${who} not linked any more. ${then}`.trim(),
    actionHint: getActionHint(ERROR_CODES.AI_NOT_LINKED, gone[0]),
    provider: gone[0],
    status: 422,
  });
}

/** For those that were called with `@`. One that is switched off is refused too, so that nobody else answers for it. */
export function assertCalled(
  adapters: Pick<AdapterRegistryLike, 'has' | 'linkedOf'>,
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
    actionHint: 'Switch it on in Settings.',
    provider: off[0],
    status: 422,
  });
}
