import type { ProviderHealth } from '../../../shared/types.js';

export interface SuggestionLineProps {
  /** The question below whose answers it stands. What waits for the owner is in `MemoryHere`. */
  runId: string;
  /** For whom it can be remembered. */
  providers: ProviderHealth[];
}

/** One quiet line at the end of a turn: a sentence of the owner that could be remembered. */
export function SuggestionLine(_props: SuggestionLineProps): null {
  return null;
}
