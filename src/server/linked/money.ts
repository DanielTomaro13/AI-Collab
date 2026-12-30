import type { QualityTier } from '../../shared/types.js';
import type { LinkedAi, Price } from './types.js';

/** What an unknown price counts as, in dollars per million tokens: the highest that the app knows. */
const NOT_KNOWN: Price = { in: 15, out: 75 };

/** Null: it costs nothing. `isAssumed`: the price is not known, so the limits count it high and nobody sees a sum. */
export function priceFor(
  { place, settings }: Pick<LinkedAi, 'place' | 'settings'>,
  quality: QualityTier,
): (Price & { isAssumed: boolean }) | null {
  if (place !== 'company') return null;
  const price = settings.price?.[quality];
  return price ? { ...price, isAssumed: false } : { ...NOT_KNOWN, isAssumed: true };
}
