import type { MessageRecord, ProviderHealth, ProviderId } from '../../shared/types.js';
import { ERROR_CODES, getActionHint } from '../../shared/errors.js';
import {
  AGENT_META,
  formatCostUsd,
  formatDurationMs,
  formatTokens,
  getTransportLabel,
  parseCritiqueVerdict,
} from '../lib/format.js';
import { CopyIcon, RetryIcon, StarIcon, StopIcon } from './Icons.js';
import { MarkdownView, type FullscreenContent } from './MarkdownView.js';

interface MessageCardProps {
  message: MessageRecord;
  providerHealth?: ProviderHealth;
  roleOverride?: string;
  isSynthesis?: boolean;
  onExpand?: (item: FullscreenContent) => void;
  onRetry?: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent?: (runId: string, agentId: ProviderId) => void;
  onToggleStar?: (messageId: string, nextStarred: boolean) => void;
  onToast: (msg: string) => void;
}

export function MessageCard({
  message,
  providerHealth,
  roleOverride,
  isSynthesis,
  onExpand,
  onRetry,
  onCancelAgent,
  onToggleStar,
  onToast,
}: MessageCardProps) {
  const agentMeta = message.agentId ? AGENT_META[message.agentId] : null;
  const critique = message.kind === 'critique' ? parseCritiqueVerdict(message.parsedVerdictJson) : null;
  const transportTag = getTransportLabel(message.transportMode);
  const latencyStr = formatDurationMs(message.latencyMs);
  const tokensStr = formatTokens(message.inputTokens, message.outputTokens);
  const costStr = formatCostUsd(message.estimatedCostUsd);

  const canRetryViaApi =
    message.status === 'error' &&
    (message.errorCode === ERROR_CODES.CLI_SUBSCRIPTION_CAP ||
      message.errorCode === ERROR_CODES.CLI_NOT_FOUND ||
      message.errorCode === ERROR_CODES.CLI_AUTH_EXPIRED) &&
    Boolean(providerHealth?.hasApiFallback);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(message.content).then(() => onToast('Response copied'));
  };

  const cardClasses = [
    'message-card',
    agentMeta ? agentMeta.colorClass : '',
    isSynthesis ? 'synthesis-card' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <article className={cardClasses}>
      <header className="message-card-header">
        <div className="message-card-identity">
          {agentMeta && <span className={`agent-dot ${agentMeta.colorClass}`} aria-hidden="true" />}
          <span className="agent-name-tag">
            {isSynthesis
              ? `Synthesis · ${agentMeta?.name ?? 'Moderator'}`
              : agentMeta?.name ?? 'Assistant'}
          </span>
          {(roleOverride || message.stepRoleLabel) && (
            <span className="role-pill">{roleOverride || message.stepRoleLabel}</span>
          )}
          {critique && (
            <span className={`stance-pill ${critique.stance}`}>
              {critique.stance}
              {critique.confidence != null ? ` ${Math.round(critique.confidence * 100)}%` : ''}
            </span>
          )}
          {message.status === 'aborted' && <span className="role-pill">Stopped</span>}
          {message.status === 'interrupted' && <span className="role-pill">Interrupted</span>}
        </div>

        <div className="message-card-actions">
          {message.status === 'streaming' && message.runId && message.agentId && onCancelAgent && (
            <button
              type="button"
              className="card-action-btn"
              onClick={() => onCancelAgent(message.runId!, message.agentId!)}
              aria-label={`Stop ${agentMeta?.name ?? 'agent'}`}
            >
              <StopIcon size={13} />
              Stop
            </button>
          )}
          {message.content && onExpand && (
            <button
              type="button"
              className="card-action-btn"
              onClick={() =>
                onExpand({
                  kind: 'markdown',
                  title: `${agentMeta?.name ?? 'Assistant'}${
                    roleOverride || message.stepRoleLabel
                      ? ` · ${roleOverride || message.stepRoleLabel}`
                      : ''
                  }`,
                  markdown: message.content,
                  messageId: message.id,
                })
              }
              aria-label={`Inspect ${agentMeta?.name ?? 'response'}`}
            >
              Inspect
            </button>
          )}
          {message.content && (
            <button
              type="button"
              className="card-action-btn"
              onClick={handleCopy}
              aria-label="Copy response"
            >
              <CopyIcon />
              Copy
            </button>
          )}
          {onToggleStar && (
            <button
              type="button"
              className={message.starred ? 'card-action-btn starred' : 'card-action-btn'}
              onClick={() => onToggleStar(message.id, !message.starred)}
              aria-label={message.starred ? 'Unstar message' : 'Star message'}
            >
              <StarIcon filled={message.starred} />
            </button>
          )}
          {onRetry &&
            (message.status === 'error' ||
              message.status === 'aborted' ||
              message.status === 'interrupted') && (
              <button
                type="button"
                className="card-action-btn"
                onClick={() => onRetry(message.id, false)}
                aria-label="Retry response"
              >
                <RetryIcon />
                Retry
              </button>
            )}
        </div>
      </header>

      {message.thinking && (
        <details className="thinking-details">
          <summary>Reasoning / Thinking</summary>
          <div className="thinking-body">{message.thinking}</div>
        </details>
      )}

      <div className="message-card-body">
        {message.content ? (
          <MarkdownView content={message.content} onExpand={onExpand} onToast={onToast} />
        ) : message.status === 'streaming' ? (
          <div className="streaming-indicator">
            <span className="streaming-dot" />
            <span>Thinking &amp; streaming…</span>
          </div>
        ) : null}

        {critique?.top_risk && (
          <div className="vs-callout">
            <span className="vs-callout-head">Top Risk Flagged</span>
            <span>{critique.top_risk}</span>
          </div>
        )}

        {message.status === 'streaming' && message.content && (
          <div className="streaming-indicator">
            <span className="streaming-dot" />
            <span>Streaming…</span>
          </div>
        )}

        {message.status === 'error' && (
          <div className="error-box" role="alert">
            <span className="error-box-title">
              {message.errorCode ?? 'Error'}: {message.errorDetail ?? 'Agent failed to complete.'}
            </span>
            <span className="error-box-hint">
              {getActionHint(
                message.errorCode ?? 'INTERNAL_ERROR',
                message.agentId ?? undefined,
                providerHealth?.resetsAtMs ?? undefined
              )}
            </span>
            {onRetry && (
              <div className="error-box-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => onRetry(message.id, false)}
                >
                  <RetryIcon />
                  Retry
                </button>
                {canRetryViaApi && (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => onRetry(message.id, true)}
                  >
                    Retry via API ($)
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {(transportTag || message.modelId || latencyStr || tokensStr || costStr) && (
        <footer className="message-card-footer">
          {transportTag && <span className="transport-tag">{transportTag}</span>}
          {message.modelId && <span>{message.modelId}</span>}
          {latencyStr && <span>{latencyStr}</span>}
          {tokensStr && <span>{tokensStr}</span>}
          {costStr && <span>{costStr}</span>}
        </footer>
      )}
    </article>
  );
}
