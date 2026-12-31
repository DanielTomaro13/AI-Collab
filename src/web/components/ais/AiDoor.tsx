import { useContext, type ReactNode } from 'react';
import type { ProviderId } from '../../../shared/types.js';
import { ShowAi } from '../../lib/ais-context.js';

/** The mark and the name of an AI, as one button that opens its page. Where a tap chooses, they stay what they are. */
export function AiDoor({ agent, children }: { agent: ProviderId | null | undefined; children: ReactNode }) {
  const showAi = useContext(ShowAi);
  if (!agent || !showAi) return <>{children}</>;
  return (
    <button type="button" className="ai-door" aria-haspopup="dialog" onClick={() => showAi(agent)}>
      {children}
    </button>
  );
}
