import { useMemo } from 'react';
import type {
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RunRecord,
} from '../../shared/types.js';
import { AGENT_META } from '../lib/format.js';
import { plainDetail } from '../lib/readable.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';
import { WorkStrip } from './WorkView.js';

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
  /** A run that waits here waits because of its last step. */
  const stopped = messages.at(-1)?.status === 'aborted';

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
            {stopped ? 'This step was stopped' : 'This step did not work'}
          </div>
          <div className="option-card-desc">
            {!stopped && plainDetail(run.errorMessage)} Retry it, or leave it out and go on with what
            the step before it wrote.
          </div>
          <div className="relay-paused-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => onResumeRelay(run.id, 'retry')}
            >
              Retry this step
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onResumeRelay(run.id, 'skip')}
            >
              Leave it out
            </button>
          </div>
        </div>
      )}

      <WorkStrip run={run} messages={messages} onExpand={onExpand} />
    </div>
  );
}
