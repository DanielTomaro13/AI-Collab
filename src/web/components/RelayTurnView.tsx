import { useMemo } from 'react';
import type {
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RunRecord,
} from '../../shared/types.js';
import { AGENT_META } from '../lib/format.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';

interface RelayTurnViewProps {
  run: RunRecord;
  messages: MessageRecord[];
  providers: ProviderHealth[];
  onExpand: (item: FullscreenContent) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent: (runId: string, agentId: ProviderId) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onResumeRelay: (runId: string, action: 'retry' | 'skip') => void;
  onToast: (msg: string) => void;
}

export function RelayTurnView({
  run,
  messages,
  providers,
  onExpand,
  onRetryMessage,
  onCancelAgent,
  onToggleStar,
  onResumeRelay,
  onToast,
}: RelayTurnViewProps) {
  const healthMap = useMemo(
    () => new Map(providers.map((p) => [p.provider, p])),
    [providers]
  );

  return (
    <div className="relay-timeline">
      {messages.map((msg, idx) => (
        <div key={msg.id} className="cards-stack">
          <div className="relay-step-head">
            <span className="relay-step-num">{idx + 1}</span>
            <span>
              {msg.stepRoleLabel || `Step ${idx + 1}`}
              {msg.agentId ? ` · ${AGENT_META[msg.agentId].name}` : ''}
            </span>
          </div>
          <MessageCard
            message={msg}
            providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
            onExpand={onExpand}
            onRetry={onRetryMessage}
            onCancelAgent={onCancelAgent}
            onToggleStar={onToggleStar}
            onToast={onToast}
          />
        </div>
      ))}

      {run.status === 'paused_on_error' && (
        <div className="relay-paused-bar" role="alert">
          <div className="option-card-title">
            Relay paused on error{run.errorMessage ? `: ${run.errorMessage}` : ''}
          </div>
          <div className="option-card-desc">
            Retry the failed step or skip it and hand off the previous step&apos;s output to the
            next agent.
          </div>
          <div className="relay-paused-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => onResumeRelay(run.id, 'retry')}
            >
              Retry Step
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onResumeRelay(run.id, 'skip')}
            >
              Skip &amp; Continue
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
