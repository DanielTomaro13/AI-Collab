import type { ProviderHealth, ProviderId } from '../../../shared/types.js';

export interface MemoryOfAiProps {
  agent: ProviderId;
  /** The open conversation, for what goes along with the next question. Null while there is none. */
  threadId: string | null;
  /** For whom a line can be. */
  providers: ProviderHealth[];
  /** To the page "Remembered", where the lines for all AIs are. */
  onShowAll: () => void;
  /** To the conversation, and to the message in it, that a line comes from. */
  onOpenThread: (threadId: string, messageId?: string) => void;
}

/** On the page of an AI: what it remembers. The lines are in `MemoryHere`. */
export function MemoryOfAi(_props: MemoryOfAiProps) {
  return (
    <section className="settings-card" aria-labelledby="memory-of-ai-title">
      <h3 id="memory-of-ai-title">What it remembers</h3>
    </section>
  );
}
