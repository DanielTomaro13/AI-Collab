import { createContext, useContext } from 'react';
import type { MessageRecord, ProviderHealth, ProviderId } from '../../shared/types.js';
import { ERROR_CODES, getActionHint } from '../../shared/errors.js';
import type { Citation } from '../../shared/access.js';
import { AGREEMENT_HEADING, splitFinalAnswer } from '../../shared/final-answer.js';
import { gotPlace } from '../../shared/workload.js';
import { describeLatestActivity } from '../lib/access.js';
import {
  AGENT_META,
  STANCE_WORDS,
  WAITS_FOR_PLACE,
  describeFailure,
  failureDetail,
  formatCostUsd,
  formatDurationMs,
  formatTokens,
  getTransportLabel,
  parseCritiqueVerdict,
} from '../lib/format.js';
import { visibleText } from '../lib/readable.js';
import { AgentMark } from './AgentMark.js';
import { SourceList, UsedList } from './AnswerExtras.js';
import { CopyIcon, ExpandIcon, RetryIcon, StarIcon, StopIcon } from './Icons.js';
import { MarkdownView, type FullscreenContent } from './MarkdownView.js';

/** The role from the library that the answers of this run were written in. */
export const RoleOfRun = createContext<string | null>(null);

interface MessageCardProps {
  message: MessageRecord;
  providerHealth?: ProviderHealth;
  roleOverride?: string;
  isSynthesis?: boolean;
  /** Replaces the agent's name in the header. */
  title?: string;
  /** Sources to list instead of the ones of this message alone. */
  citations?: Citation[];
  onExpand?: (item: FullscreenContent) => void;
  onRetry?: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent?: (runId: string, agentId: ProviderId) => void;
  onToggleStar?: (messageId: string, nextStarred: boolean) => void;
  onToast: (msg: string) => void;
}

/** Commands stand between backticks. */
function HintText({ text }: { text: string }) {
  return (
    <span className="error-box-hint">
      {text.split('`').map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part))}
    </span>
  );
}

export function MessageCard({
  message,
  providerHealth,
  roleOverride,
  isSynthesis,
  title,
  citations,
  onExpand,
  onRetry,
  onCancelAgent,
  onToggleStar,
  onToast,
}: MessageCardProps) {
  const role = useContext(RoleOfRun);
  const agentMeta = message.agentId ? AGENT_META[message.agentId] : null;
  const critique = message.kind === 'critique' ? parseCritiqueVerdict(message.parsedVerdictJson) : null;
  const text = visibleText(message);
  const { work, agreement } = isSynthesis ? splitFinalAnswer(text) : { work: text, agreement: '' };
  const activityNow = message.status === 'streaming' ? describeLatestActivity(message) : null;
  const transportTag = getTransportLabel(message.transportMode);
  const latencyStr = formatDurationMs(message.latencyMs);
  const tokensStr = formatTokens(message.inputTokens, message.outputTokens);
  const costStr = formatCostUsd(message.estimatedCostUsd);

  const detail = failureDetail(message);
  const canRetryViaApi =
    message.status === 'error' &&
    (message.errorCode === ERROR_CODES.CLI_SUBSCRIPTION_CAP ||
      message.errorCode === ERROR_CODES.CLI_NOT_FOUND ||
      message.errorCode === ERROR_CODES.CLI_AUTH_EXPIRED) &&
    Boolean(providerHealth?.hasApiFallback);

  const handleCopy = () => {
    // Whoever copies a final answer wants the work, without the remarks about the agents.
    void navigator.clipboard?.writeText(work || text).then(() => onToast('Copied'));
  };

  const cardClasses = [
    'message-card',
    agentMeta ? agentMeta.colorClass : '',
    isSynthesis ? 'synthesis-card' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <article className={cardClasses} data-message-id={message.id}>
      <header className="message-card-header">
        <div className="message-card-identity">
          {message.agentId && <AgentMark agentId={message.agentId} size={24} />}
          <span className="agent-name-tag">
            {title ??
              (isSynthesis
                ? 'Final answer'
                : agentMeta?.name ?? 'Assistant')}
            {role && message.kind === 'reply' && !title && !isSynthesis && ` as ${role}`}
          </span>
          {(roleOverride || message.stepRoleLabel) && (
            <span className="role-pill">{roleOverride || message.stepRoleLabel}</span>
          )}
          {critique && (
            <span className={`stance-pill ${critique.stance}`}>
              {STANCE_WORDS[critique.stance]}
              {critique.confidence != null
                ? ` · ${Math.round(critique.confidence * 100)}% sure`
                : ''}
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
          {text && onExpand && (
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
                  markdown: text,
                  messageId: message.id,
                })
              }
              aria-label={`Open ${agentMeta ? `${agentMeta.name}'s answer` : 'the answer'} full size`}
              title="Open full size"
            >
              <ExpandIcon />
            </button>
          )}
          {text && (
            <button
              type="button"
              className="card-action-btn"
              onClick={handleCopy}
              aria-label="Copy the answer"
              title="Copy"
            >
              <CopyIcon />
            </button>
          )}
          {onToggleStar && (
            <button
              type="button"
              className={message.starred ? 'card-action-btn starred' : 'card-action-btn'}
              onClick={() => onToggleStar(message.id, !message.starred)}
              aria-label={message.starred ? 'Remove the star' : 'Mark with a star'}
              title={message.starred ? 'Remove the star' : 'Mark with a star'}
            >
              <StarIcon filled={message.starred} />
            </button>
          )}
          {onRetry &&
            (message.status === 'aborted' || message.status === 'interrupted') && (
              <button
                type="button"
                className="card-action-btn"
                onClick={() => onRetry(message.id, false)}
                aria-label="Retry this answer"
              >
                <RetryIcon />
                Retry
              </button>
            )}
        </div>
      </header>

      {message.thinking && (
        <details className="thinking-details">
          <summary>What it was thinking</summary>
          <div className="thinking-body">{message.thinking}</div>
        </details>
      )}

      <div className="message-card-body">
        {work && <MarkdownView content={work} onExpand={onExpand} onToast={onToast} />}
        {/* On its own, so that code left open in the work does not swallow it. */}
        {agreement && (
          <MarkdownView
            content={`## ${AGREEMENT_HEADING}\n\n${agreement}`}
            onExpand={onExpand}
            onToast={onToast}
          />
        )}

        {critique?.top_risk && (
          <div className="vs-callout">
            <span className="vs-callout-head">Biggest risk</span>
            <span>{critique.top_risk}</span>
          </div>
        )}

        {message.status === 'streaming' && (
          <div className="streaming-indicator">
            {gotPlace(message) ? (
              <>
                <span className="streaming-dot" />
                <span>{activityNow ?? (text ? 'Writing…' : 'Thinking…')}</span>
              </>
            ) : (
              <span>{WAITS_FOR_PLACE}</span>
            )}
          </div>
        )}

        {message.status === 'error' && (
          <div className="error-box" role="alert">
            <span className="error-box-title">
              {describeFailure(message.errorCode, agentMeta?.name)}
            </span>
            {detail && <span>{detail}</span>}
            <HintText
              text={getActionHint(
                message.errorCode ?? 'INTERNAL_ERROR',
                message.agentId ?? undefined,
                providerHealth?.resetsAtMs ?? providerHealth?.cooldownUntilMs ?? undefined
              )}
            />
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

        <UsedList messageId={message.id} activity={message.activity} />
        <SourceList citations={citations ?? message.citations} />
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
