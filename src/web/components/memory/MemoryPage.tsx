import type { ProviderHealth } from '../../../shared/types.js';

export interface MemoryPageProps {
  /** For whom a line can be. */
  providers: ProviderHealth[];
  /** To the conversation, and to the message in it, that a line comes from. */
  onOpenThread: (threadId: string, messageId?: string) => void;
}

/** The page "Remembered": everything that is remembered, and what waits for a yes. The lines are in `MemoryHere`. */
export function MemoryPage(_props: MemoryPageProps) {
  return <p className="option-card-desc">This is all that AI-Collab remembers. Your AIs read it with every question.</p>;
}
