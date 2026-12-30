import {
  LEAD_CONTEXT,
  TEAM_CONTEXT,
  TOKENS_PER_PAGE,
  USUAL_ANSWER,
  type GoneAi,
  type LinkedState,
  type LinkedView,
} from '../../shared/linked.js';
import type { QualityTier } from '../../shared/types.js';
import { roomFor } from './fit.js';
import { isSureHome } from './place.js';
import type { LinkedAi, LinkedPrice } from './types.js';

const calls = ({ id, name, short, letters, colour, settings }: LinkedAi): GoneAi => ({
  id,
  name,
  short,
  ...(settings.earlier.length > 0 ? { earlier: settings.earlier } : {}),
  letters,
  colour,
});

/** For the phone, of one that was removed. */
export const goneOf = calls;

const originOf = (address: string | null): string | null =>
  address && URL.canParse(address) ? new URL(address).origin : null;

/** Own computers that are behind one address answer one question at a time. */
export const serverOf = ({ place, address }: Pick<LinkedAi, 'place' | 'address'>): string | null =>
  place === 'company' ? null : originOf(address);

function priceOf({ place, settings }: LinkedAi): LinkedView['price'] {
  if (place !== 'company') return null;
  if (!settings.price) return 'unknown';
  return { fast: usual(settings.price, 'fast'), deep: usual(settings.price, 'deep'), asOf: settings.price.at };
}
const usual = (price: LinkedPrice, quality: QualityTier): number =>
  (USUAL_ANSWER.tokensIn * price[quality].in + USUAL_ANSWER.tokensOut * price[quality].out) / 1e6;

/**
 * What every device may know about a linked AI. `all`: every row, to say who shares a computer. `most`: the tokens that
 * the app sends to a company at once.
 */
export function viewOf(
  ai: LinkedAi,
  now: { state: LinkedState; untilMs?: number },
  all: readonly LinkedAi[],
  most: number,
): LinkedView {
  const { id, place, address, settings } = ai;
  const server = serverOf(ai);
  const others = all.filter((other) => other.id !== id && other.removedAt === null);
  return {
    ...calls(ai),
    place,
    placeName: ai.placeName,
    sharesWith: server ? others.filter((other) => serverOf(other) === server).map((other) => other.id) : [],
    passesOn: settings.passesOn,
    models: settings.models,
    pages: Math.max(1, Math.round(Math.min(most, roomFor(ai, 'fast', most)) / TOKENS_PER_PAGE)),
    seesPictures: settings.seesPictures,
    worksInTeams: settings.context >= TEAM_CONTEXT,
    canLead: settings.mayLead && settings.context >= LEAD_CONTEXT,
    price: priceOf(ai),
    speed: settings.speed,
    byItself: ai.byItself,
    onlyByHand: place === 'own-network' && !settings.staysHome && !isSureHome(address ?? ''),
    isTested: settings.testedAt !== null,
    isOn: ai.isOn,
    ...now,
  };
}
