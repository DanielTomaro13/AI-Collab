import type { MessageRecord, TeamPlan } from '../../shared/types.js';
import type { TeamQuestion } from '../../shared/workload.js';
import { AGENT_META } from '../lib/format.js';
import { plainDetail, visibleText } from '../lib/readable.js';
import type { ReviewFinding, TeamReviewView, TeamSectionView } from '../lib/team.js';
import { AgentMark } from './AgentMark.js';
import { UsedList } from './AnswerExtras.js';
import { ChevronIcon, RetryIcon } from './Icons.js';
import { MarkdownView, type FullscreenContent } from './MarkdownView.js';

interface TeamworkDetailsProps {
  plan: TeamPlan | null;
  planMessages: MessageRecord[];
  sections: TeamSectionView[];
  otherDrafts: MessageRecord[];
  /** What the agents asked each other after their parts were done. */
  questions?: TeamQuestion[];
  /** Answers that failed and can be tried again. */
  failedAnswers?: MessageRecord[];
  reviews: TeamReviewView[];
  mergedBy: string | null;
  /** The sections as they were before the final answer was written, when that differs from it. */
  unmergedText: string | null;
  onExpand: (item: FullscreenContent) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onToast: (msg: string) => void;
}

const OUTCOME_WORDS: Record<TeamSectionView['outcome'], string> = {
  written: 'Written',
  fixed: 'Fixed after the check',
  failed: 'Not finished',
  skipped: 'Left out',
};

export function TeamworkDetails({
  plan,
  planMessages,
  sections,
  otherDrafts,
  questions = [],
  failedAnswers = [],
  reviews,
  mergedBy,
  unmergedText,
  onExpand,
  onRetryMessage,
  onToast,
}: TeamworkDetailsProps) {
  const planNotes = planMessages.map((m) => visibleText(m)).filter((text) => text.trim());
  const failedPlans = planMessages.filter((m) => m.status === 'error');
  const draftProps = { onExpand, onRetryMessage };

  return (
    <div className="teamwork-drawer">
      {plan && (
        <section className="teamwork-block" aria-label="Goal">
          <h3 className="teamwork-heading">Goal</h3>
          <p className="teamwork-goal">{plan.goal}</p>
          {plan.successCriteria.length > 0 && (
            <Fold summary="What counts as done">
              <ul className="teamwork-bullets">
                {plan.successCriteria.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </Fold>
          )}
          {planNotes.map((text, i) => (
            <Fold key={i} summary="Notes on the plan">
              <MarkdownView content={text} onExpand={onExpand} onToast={onToast} />
            </Fold>
          ))}
        </section>
      )}

      {failedPlans.map((m) => (
        <DraftProblem key={m.id} message={m} onRetryMessage={onRetryMessage} />
      ))}

      {(sections.length > 0 || otherDrafts.length > 0) && (
        <section className="teamwork-block" aria-label="Who wrote what">
          <h3 className="teamwork-heading">Who wrote what</h3>
          <ol className="teamwork-list">
            {sections.map((section) => (
              <li key={section.id}>
                <div className="teamwork-row">
                  <AgentMark agentId={section.owner} />
                  <span className="teamwork-row-text">
                    <span className="option-card-title">{section.title}</span>
                    <span className="option-card-desc">
                      {AGENT_META[section.owner].name} · {section.role}
                      {section.takenOverFrom &&
                        `, taken over from ${AGENT_META[section.takenOverFrom].name}`}
                    </span>
                  </span>
                  <span className={`outcome-pill ${section.outcome}`}>
                    {OUTCOME_WORDS[section.outcome]}
                  </span>
                </div>
                <Drafts drafts={section.drafts} title={section.title} {...draftProps} />
              </li>
            ))}
            {otherDrafts.map((draft) => (
              <li key={draft.id}>
                <div className="teamwork-row">
                  {draft.agentId && <AgentMark agentId={draft.agentId} />}
                  <span className="teamwork-row-text">
                    <span className="option-card-title">{draft.stepRoleLabel ?? 'Draft'}</span>
                    <span className="option-card-desc">
                      {draft.agentId ? AGENT_META[draft.agentId].name : 'Agent'}
                    </span>
                  </span>
                </div>
                <Drafts drafts={[draft]} title={draft.stepRoleLabel ?? 'Draft'} {...draftProps} />
              </li>
            ))}
          </ol>
        </section>
      )}

      {questions.length > 0 && (
        <section className="teamwork-block" aria-label="What they asked each other">
          <h3 className="teamwork-heading">What they asked each other</h3>
          <ol className="teamwork-list">
            {questions.map((q) => (
              <li key={q.id}>
                <div className="teamwork-row">
                  <AgentMark agentId={q.from} />
                  <span className="teamwork-row-text">
                    <span className="option-card-title">
                      {AGENT_META[q.from].name} asked {AGENT_META[q.to].name}
                    </span>
                    <span className="option-card-desc">{q.question}</span>
                  </span>
                </div>
                <div className="teamwork-row">
                  <AgentMark agentId={q.to} />
                  <span className="teamwork-row-text">
                    <span className="option-card-title">{AGENT_META[q.to].name}</span>
                    {q.answer ? (
                      <MarkdownView content={q.answer} onExpand={onExpand} onToast={onToast} />
                    ) : (
                      <span className="option-card-desc">Did not answer</span>
                    )}
                  </span>
                </div>
              </li>
            ))}
          </ol>
          {failedAnswers.map((m) => (
            <DraftProblem key={m.id} message={m} onRetryMessage={onRetryMessage} />
          ))}
        </section>
      )}

      {reviews.length > 0 && (
        <section className="teamwork-block" aria-label="What the reviewers found">
          <h3 className="teamwork-heading">What the reviewers found</h3>
          <ol className="teamwork-list">
            {reviews.map((review) => (
              <li key={review.message.id}>
                <Review
                  review={review}
                  onExpand={onExpand}
                  onRetryMessage={onRetryMessage}
                  onToast={onToast}
                />
              </li>
            ))}
          </ol>
        </section>
      )}

      {(mergedBy || unmergedText) && (
        <section className="teamwork-block" aria-label="Final answer">
          <h3 className="teamwork-heading">Final answer</h3>
          {mergedBy && (
            <p className="teamwork-goal">{mergedBy} put the parts together into the final answer.</p>
          )}
          {unmergedText && (
            <button
              type="button"
              className="pill-btn"
              onClick={() =>
                onExpand({ kind: 'markdown', title: 'Before the final answer', markdown: unmergedText })
              }
            >
              Read the sections as they were
            </button>
          )}
        </section>
      )}
    </div>
  );
}

function Drafts({
  drafts,
  title,
  onExpand,
  onRetryMessage,
}: {
  drafts: MessageRecord[];
  title: string;
  onExpand: (item: FullscreenContent) => void;
  onRetryMessage: (messageId: string) => void;
}) {
  const readable = drafts.filter((m) => m.content.trim());
  const failed = drafts.filter((m) => m.status === 'error');
  const retryable = drafts.some((m) => m.status === 'completed') ? [] : failed.slice(-1);
  return (
    <>
      {drafts.map((m) => (
        <UsedList key={m.id} messageId={m.id} activity={m.activity} />
      ))}
      {retryable.map((m) => (
        <DraftProblem key={m.id} message={m} onRetryMessage={onRetryMessage} />
      ))}
      {readable.length > 0 && (
        <div className="teamwork-actions">
          {readable.map((m) => {
            const what =
              m.kind === 'team_revision'
                ? 'fixed version'
                : m.status === 'completed'
                  ? 'draft'
                  : 'unfinished draft';
            const name = m.agentId ? AGENT_META[m.agentId].name : 'Agent';
            return (
              <button
                key={m.id}
                type="button"
                className="pill-btn"
                aria-label={`Read ${what} of “${title}” by ${name}`}
                onClick={() =>
                  onExpand({
                    kind: 'markdown',
                    title: `${name} · ${title}`,
                    markdown: visibleText(m),
                    messageId: m.id,
                  })
                }
              >
                Read {what}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

function DraftProblem({
  message,
  onRetryMessage,
}: {
  message: MessageRecord;
  onRetryMessage: (messageId: string) => void;
}) {
  return (
    <div className="teamwork-problem">
      <span>{plainDetail(message.errorDetail) ?? 'This agent could not finish.'}</span>
      <button type="button" className="pill-btn" onClick={() => onRetryMessage(message.id)}>
        <RetryIcon />
        Try again
      </button>
    </div>
  );
}

function Review({
  review,
  onExpand,
  onRetryMessage,
  onToast,
}: {
  review: TeamReviewView;
  onExpand: (item: FullscreenContent) => void;
  onRetryMessage: (messageId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { message, critical, gaps, fixes, comments } = review;
  const name = message.agentId ? AGENT_META[message.agentId].name : 'A reviewer';
  const verdict = critical ? 'Serious gap' : critical === false && gaps.length === 0 ? 'No gaps' : null;

  return (
    <>
      <div className="teamwork-row">
        {message.agentId && <AgentMark agentId={message.agentId} />}
        <span className="teamwork-row-text">
          <span className="option-card-title">{name}</span>
          <span className="option-card-desc">checked the others&apos; work</span>
        </span>
        {verdict && (
          <span className={critical ? 'outcome-pill failed' : 'outcome-pill written'}>{verdict}</span>
        )}
      </div>
      <UsedList messageId={message.id} activity={message.activity} />
      {message.status === 'error' && (
        <DraftProblem message={message} onRetryMessage={onRetryMessage} />
      )}
      {gaps.length > 0 && <Findings title="Missing or wrong" findings={gaps} />}
      {fixes.length > 0 && (
        <div className="teamwork-findings">
          <h4>Fixes</h4>
          {fixes.map((fix, i) => (
            <Fold key={i} summary={`Fix for “${fix.section}”`}>
              <MarkdownView content={fix.text} onExpand={onExpand} onToast={onToast} />
            </Fold>
          ))}
        </div>
      )}
      {comments.trim() && (
        <Fold summary="Full comments" open={critical === null}>
          <MarkdownView content={comments} onExpand={onExpand} onToast={onToast} />
        </Fold>
      )}
    </>
  );
}

function Findings({ title, findings }: { title: string; findings: ReviewFinding[] }) {
  return (
    <div className="teamwork-findings">
      <h4>{title}</h4>
      <ul className="teamwork-bullets">
        {findings.map((finding, i) => (
          <li key={i}>
            {finding.section && <strong>{finding.section}: </strong>}
            {finding.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Fold({
  summary,
  open,
  children,
}: {
  summary: string;
  open?: boolean;
  children: React.ReactNode;
}) {
  return (
    <details className="fold" open={open}>
      <summary>
        <span>{summary}</span>
        <ChevronIcon size={14} className="chevron" />
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}
