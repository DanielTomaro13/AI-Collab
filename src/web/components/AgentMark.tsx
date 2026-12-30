import type { ReactNode } from 'react';
import { isBuiltIn, type BuiltInId, type ProviderId } from '../../shared/types.js';
import { linkedLook } from '../../shared/wording.js';
import { agentMeta } from '../lib/format.js';

/** Own simple shapes, so agents can be told apart without relying on colour. */
const SHAPES: Record<BuiltInId, ReactNode> = {
  antigravity: <path d="M6 13l6-6 6 6M6 19l6-6 6 6" />,
  claude: <path d="M12 4v16M4 12h16M6.3 6.3l11.4 11.4M17.7 6.3L6.3 17.7" />,
  grok: <path d="M19 5L5 19M8 5H5v3M16 19h3v-3" />,
  codex: <path d="M12 4l7 4v8l-7 4-7-4V8z" />,
};

export function AgentMark({ agentId, size = 26 }: { agentId: ProviderId; size?: number }) {
  const { letters } = isBuiltIn(agentId) ? { letters: '' } : linkedLook(agentId);
  return (
    <span className={`agent-mark ${agentMeta(agentId).colorClass}`} aria-hidden="true">
      <svg width={size} height={size} viewBox="-5 -5 34 34" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        {isBuiltIn(agentId) ? (
          SHAPES[agentId]
        ) : (
          <text x="12" y="12.5" fill="currentColor" stroke="none" fontSize="15" fontWeight="700" textAnchor="middle" dominantBaseline="central">
            {letters}
          </text>
        )}
      </svg>
    </span>
  );
}
