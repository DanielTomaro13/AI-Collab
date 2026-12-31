import { createContext } from 'react';
import type { ProviderId } from '../../shared/types.js';
import { NO_MEMORY_STATE, type MemoryState } from './use-memory.js';

/**
 * Opens the page of an AI, for its mark and name wherever they stand. Null where a tap means something else, such as
 * choosing whom to ask.
 */
export const ShowAi = createContext<((id: ProviderId) => void) | null>(null);

/** What is remembered, for the pages that show it and for the line below an answer. */
export const MemoryHere = createContext<MemoryState>(NO_MEMORY_STATE);
