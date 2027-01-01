import { createContext, useContext } from 'react';
import { readRunLinked, type RunLinked } from '../../shared/linked.js';
import { isBuiltIn, type MessageRecord, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import { ERROR_CODES } from '../../shared/errors.js';
import type { Citation } from '../../shared/access.js';
import { AGREEMENT_HEADING, splitFinalAnswer } from '../../shared/final-answer.js';
import { gotPlace } from '../../shared/workload.js';
import { describeLatestActivity } from '../lib/access.js';
import {
  STANCE_WORDS,
  waitsFor,
  agentMeta,
  describeFailure,
  failureDetail,
  formatCostUsd,
  formatDurationMs,
  formatTokens,
  getTransportLabel,
  parseCritiqueVerdict,
} from '../lib/format.js';
import { hasNoPrice, hintFor, sayMissed, stageWords, whereItWas, type AnswerNotes } from '../lib/linked.js';
import { visibleText } from '../lib/readable.js';
import { WorkspaceOfTurns } from '../lib/use-workspaces.js';
import { AgentMark } from './AgentMark.js';
import { AiDoor } from './ais/AiDoor.js';
import { SourceList, UsedList } from './AnswerExtras.js';
import { CopyIcon, ExpandIcon, RetryIcon, StarIcon, StopIcon } from './Icons.js';
import { MarkdownView, type FullscreenContent } from './MarkdownView.js';
import { ProjectNotes } from './machines/ProjectFound.js';
import { StoppedBefore, WayBackInBox, WorkspaceDone, WorkspaceEnded, WorkspaceLines } from './machines/WorkspaceAnswer.js';
import { WithCode } from './WithCode.js';

/** The role from the library that the answers of this run were written in. */
export const RoleOfRun = createContext<string | null>(null);

/** The linked AIs that a question went to, as they were then. */
export const LinkedOfTurn = createContext<RunLinked>(readRunLinked(null));
/** What is known of the answers that are being written now. */
export const NotesOfAnswers = createContext<AnswerNotes>({});

interface MessageCardProps {
  message: MessageRecord;
  providerHealth?: ProviderHealth;
  roleOverride?: string;
  /** Written for one of several steps of a workflow. */
  isStep?: boolean;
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

export function MessageCard({
  message,
  providerHealth,
  roleOverride,
  isStep,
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
  const meta = message.agentId ? agentMeta(message.agentId) : null;
  const critique = message.kind === 'critique' ? parseCritiqueVerdict(message.parsedVerdictJson) : null;
  const text = visibleText(message);
  const { work, agreement } = isSynthesis ? splitFinalAnswer(text) : { work: text, agreement: '' };
  const activityNow = message.status === 'streaming' ? describeLatestActivity(message) : null;
  const isLinked = message.agentId !== null && message.agentId !== undefined && !isBuiltIn(message.agentId);
  const asked = useContext(LinkedOfTurn)[message.agentId ?? ''];
  const { stage, missed = asked?.missed } = useContext(NotesOfAnswers)[message.id] ?? {};
  /** Its question was asked with the workspace. */
  const ofTurns = useContext(WorkspaceOfTurns);
  const isInIt = ofTurns.runs.has(message.runId ?? '');
  const whyWithout = message.agentId ? ofTurns.without.get(message.runId ?? '')?.[message.agentId] : undefined;
  const transportTag = isLinked ? whereItWas(asked, providerHealth) : getTransportLabel(message.transportMode);
  const modelId = message.modelId || asked?.model;
  const latencyStr = formatDurationMs(message.latencyMs);
  const tokensStr = formatTokens(message.inputTokens, message.outputTokens);
  const costStr =
    formatCostUsd(message.estimatedCostUsd) || (hasNoPrice(message, asked) ? 'price not known' : '');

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
    meta ? meta.colorClass : '',
    isSynthesis ? 'synthesis-card' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const doesNow = activityNow ?? (text ? 'Writing…' : 'Thinking…');
  const indicator = (
    <div className="streaming-indicator">
      {stage && !text && !message.thinking && !activityNow ? (
        <>
          <span className="streaming-dot" />
          <span>{stageWords(stage, message.kind, isStep)}</span>
        </>
      ) : gotPlace(message) ? (
        <>
          <span className="streaming-dot" />
          <span>{doesNow}</span>
        </>
      ) : (
        <span>{waitsFor(message.agentId)}</span>
      )}
    </div>
  );

  return (
    <article className={cardClasses} data-message-id={message.id}>
      <header className="message-card-header">
        <div className="message-card-identity">
          <AiDoor agent={message.agentId}>
            {message.agentId && <AgentMark agentId={message.agentId} size={24} />}
            <span className="agent-name-tag">
              {title ??
                (isSynthesis
                  ? 'Final answer'
                  : meta?.name ?? 'Assistant')}
              {role && message.kind === 'reply' && !title && !isSynthesis && ` as ${role}`}
            </span>
          </AiDoor>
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
              aria-label={`Stop ${meta?.name ?? 'agent'}`}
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
                  title: `${meta?.name ?? 'Assistant'}${
                    roleOverride || message.stepRoleLabel
                      ? ` · ${roleOverride || message.stepRoleLabel}`
                      : ''
                  }`,
                  markdown: text,
                  messageId: message.id,
                })
              }
              aria-label={`Open ${meta ? `${meta.name}'s answer` : 'the answer'} full size`}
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

        {message.status === 'streaming' &&
          (isInIt ? (
            <WorkspaceLines message={message} words={doesNow}>
              {indicator}
            </WorkspaceLines>
          ) : (
            indicator
          ))}

        {message.status === 'error' && message.errorCode === ERROR_CODES.MACHINE_ENDED && (
          <div className="error-box" role="alert">
            <WorkspaceEnded message={message} onRetry={onRetry && (() => onRetry(message.id, false))} />
          </div>
        )}

        {message.status === 'error' && message.errorCode !== ERROR_CODES.MACHINE_ENDED && (
          <div className="error-box" role="alert">
            <span className="error-box-title">
              {describeFailure(message.errorCode, meta?.name, isLinked)}
            </span>
            {detail && <span>{detail}</span>}
            <span className="error-box-hint">
              <WithCode
                text={hintFor(
                  message,
                  providerHealth?.resetsAtMs ?? providerHealth?.cooldownUntilMs ?? undefined
                )}
              />
            </span>
            {(onRetry || isInIt) && (
              <div className="error-box-actions">
                {onRetry && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => onRetry(message.id, false)}
                  >
                    <RetryIcon />
                    Retry
                  </button>
                )}
                {onRetry && canRetryViaApi && (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => onRetry(message.id, true)}
                  >
                    Retry via API ($)
                  </button>
                )}
                {isInIt && <WayBackInBox message={message} />}
              </div>
            )}
          </div>
        )}

        {meta && missed && message.status !== 'error' && (
          <p className="answer-missed">{sayMissed(meta.name, missed)}</p>
        )}

        {isInIt && <StoppedBefore message={message} />}
        {isInIt && message.status !== 'streaming' && <WorkspaceDone message={message} />}
        {whyWithout && message.status !== 'streaming' && <ProjectNotes notes={[whyWithout]} />}
        <UsedList messageId={message.id} activity={message.activity} />
        <SourceList citations={citations ?? message.citations} />
      </div>

      {(transportTag || modelId || latencyStr || tokensStr || costStr) && (
        <footer className="message-card-footer">
          {transportTag && <span className="transport-tag">{transportTag}</span>}
          {modelId && <span className="model-tag">{modelId}</span>}
          {latencyStr && <span>{latencyStr}</span>}
          {tokensStr && <span>{tokensStr}</span>}
          {costStr && <span>{costStr}</span>}
        </footer>
      )}
    </article>
  );
}
