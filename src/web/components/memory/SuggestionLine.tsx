import { useContext, useMemo } from 'react';
import type { ProviderHealth } from '../../../shared/types.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { useKeptOpen } from '../../lib/use-kept-open.js';
import { SuggestionCard } from './SuggestionCard.js';

export interface SuggestionLineProps {
  /** The question below whose answers it stands. What waits for the owner is in `MemoryHere`. */
  runId: string;
  /** For whom it can be remembered. */
  providers: ProviderHealth[];
}

/** One quiet line at the end of a turn: a sentence of the owner that could be remembered. */
export function SuggestionLine({ runId, providers }: SuggestionLineProps) {
  const { waiting } = useContext(MemoryHere).view;
  const kept = useKeptOpen(useMemo(() => waiting.filter((one) => one.runId === runId), [waiting, runId]));
  const [suggestion] = kept.shown;
  if (!suggestion) return null;
  return (
    <SuggestionCard
      key={suggestion.id}
      suggestion={suggestion}
      providers={providers}
      isOpen={kept.isOpen(suggestion.id)}
      onOpen={() => kept.open(suggestion)}
      onClose={() => kept.close(suggestion.id)}
    />
  );
}
