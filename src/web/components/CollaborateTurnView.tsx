import { useMemo, useState } from 'react';
import {
  isBuiltIn,
  type DecisionOption,
  type MessageRecord,
  type PlanDecision,
  type ProviderHealth,
  type RunRecord,
  type RunRoundRecord,
  type WorkItemRecord,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { TeamQuestion } from '../../shared/workload.js';
import {
  isRunActive,
  listReadyProviders,
  parseSynthesisVerdict,
  parseTeamPlan,
} from '../lib/format.js';
import { collectCitations } from '../lib/access.js';
import type { DecisionProblem } from '../lib/decisions.js';
import { describeMissing } from '../lib/missing.js';
import { plainDetail, visibleText } from '../lib/readable.js';
import { buildTeamReviews, buildTeamSections, summarizeTeamwork } from '../lib/team.js';
import { SourceList } from './AnswerExtras.js';
import { DecisionCardView } from './DecisionCardView.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MarkdownView } from './MarkdownView.js';
import { ChevronIcon } from './Icons.js';
import { MessageCard } from './MessageCard.js';
import { PlanCard, type PlanWait } from './PlanCard.js';
import { TeamProgressCard } from './TeamProgressCard.js';
import { TeamworkDetails } from './TeamworkDetails.js';
import { VerdictBanner } from './VerdictBanner.js';
import { RunWorkSection, WorkStrip } from './WorkView.js';

interface CollaborateTurnViewProps {
  run: RunRecord;
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  questions?: TeamQuestion[];
  providers: ProviderHealth[];
  planWait?: PlanWait | null;
  onDecidePlan?: (runId: string, decision: PlanDecision) => Promise<boolean>;
  onHoldPlan?: (runId: string, asked: boolean) => Promise<void>;
  onStopRun?: () => void;
  onExpand: (item: FullscreenContent) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onResolveDecision: (messageId: string, option: DecisionOption) => Promise<DecisionProblem | null>;
  /** What the Room Brief says now. */
  briefMd?: string;
  onApplyBrief: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

export function CollaborateTurnView({
  run,
  rounds,
  messages,
  workItems,
  questions = [],
  providers,
  planWait,
  onDecidePlan,
  onHoldPlan = async () => {},
  onStopRun,
  onExpand,
  onRetryMessage,
  onToggleStar,
  onResolveDecision,
  briefMd,
  onApplyBrief,
  onToast,
}: CollaborateTurnViewProps) {
  const active = isRunActive(run.status);
  const [teamworkOpen, setTeamworkOpen] = useState(false);

  const healthMap = useMemo(
    () => new Map(providers.map((p) => [p.provider, p])),
    [providers]
  );

  const plan = useMemo(() => parseTeamPlan(run.planJson), [run.planJson]);
  const runWorkItems = useMemo(
    () => workItems.filter((item) => item.runId === run.id),
    [workItems, run.id]
  );

  // When the final merge did not finish, the assembled sections are the best answer there is.
  const unfinishedMerge = useMemo(() => {
    const merges = messages.filter((m) => m.kind === 'team_converge');
    if (!run.artifactMd || merges.some((m) => m.status === 'completed')) return null;
    return merges[merges.length - 1] ?? null;
  }, [messages, run.artifactMd]);

  const convergeMessage = useMemo(() => {
    if (unfinishedMerge) return null;
    const newestFirst = [...messages].reverse();
    const converged =
      newestFirst.find((m) => m.kind === 'team_converge' && m.status === 'completed') ??
      newestFirst.find((m) => m.kind === 'team_converge');
    if (converged) return converged;
    if (!active) {
      const replies = newestFirst.filter((m) => m.kind === 'reply' && m.role === 'assistant');
      // When nobody could finish, a text that was cut off says more than an agent that wrote nothing.
      const lastTries = replies.filter((m) => replies.find((other) => other.agentId === m.agentId) === m);
      return lastTries.find((m) => m.status === 'completed') ?? lastTries.find((m) => m.content.trim()) ?? replies[0] ?? null;
    }
    return null;
  }, [messages, active, unfinishedMerge]);

  const synthesisVerdict = useMemo(
    () => parseSynthesisVerdict(convergeMessage?.parsedVerdictJson),
    [convergeMessage?.parsedVerdictJson]
  );

  const { sections, otherDrafts } = useMemo(
    () => buildTeamSections(runWorkItems, messages),
    [runWorkItems, messages]
  );
  const reviews = useMemo(() => buildTeamReviews(messages, plan), [messages, plan]);
  const citations = useMemo(() => collectCitations(messages), [messages]);
  const planMessages = messages.filter((m) => m.kind === 'team_plan');
  const runQuestions = questions.filter((q) => q.runId === run.id);
  const silent = new Set(runQuestions.filter((q) => q.answer === null).map((q) => q.to));
  const failedAnswers = [...silent].flatMap((id) => {
    const last = messages.filter((m) => m.kind === 'team_answer' && m.agentId === id).at(-1);
    return last?.status === 'error' ? [last] : [];
  });
  const hasDetails =
    sections.length + otherDrafts.length + reviews.length > 0 ||
    planMessages.some((m) => m.status === 'error');
  const hasAnswer = Boolean(convergeMessage || run.artifactMd);
  const missing = describeMissing(run, messages, runWorkItems);

  const moderatorLabel = convergeMessage?.agentId
    ? agentName(convergeMessage.agentId)
    : run.moderatorAgent
      ? agentName(run.moderatorAgent)
      : 'Lead';

  if (run.status === 'waiting_steer' && plan && onDecidePlan && onStopRun) {
    return (
      <PlanCard
        run={run}
        plan={plan}
        agents={
          planWait?.participants ??
          listReadyProviders(providers).filter((id) => isBuiltIn(id) || run.selectedAgents.includes(id))
        }
        wait={planWait ?? null}
        onDecide={onDecidePlan}
        onHold={onHoldPlan}
        onStop={onStopRun}
      />
    );
  }

  if (active) {
    return (
      <TeamProgressCard
        run={run}
        rounds={rounds}
        messages={messages}
        workItems={workItems}
        questions={questions}
        onExpand={onExpand}
      />
    );
  }

  return (
    <div className="cards-stack">
      {missing && !unfinishedMerge && (
        <div className="attachment-warning" role="status">
          {missing}
        </div>
      )}

      {!hasAnswer && (
        <div className="attachment-warning" role="status">
          {run.status === 'aborted'
            ? 'Stopped before there was an answer.'
            : `The team could not finish. ${plainDetail(run.errorMessage) ?? ''}`}
        </div>
      )}

      {convergeMessage && (
        <div className="cards-stack">
          <MessageCard
            message={convergeMessage}
            providerHealth={
              convergeMessage.agentId ? healthMap.get(convergeMessage.agentId) : undefined
            }
            isSynthesis
            title={convergeMessage.kind === 'reply' ? 'Answer' : 'Team answer'}
            roleOverride={`by ${moderatorLabel}`}
            citations={citations}
            onExpand={onExpand}
            onRetry={onRetryMessage}
            onToggleStar={onToggleStar}
            onToast={onToast}
          />

          {synthesisVerdict && (
            <VerdictBanner
              verdict={synthesisVerdict}
              synthesisContent={visibleText(convergeMessage)}
              moderatorLabel={moderatorLabel}
              briefMd={briefMd}
              onApplyBrief={onApplyBrief}
              onToast={onToast}
            />
          )}

          {synthesisVerdict?.decision_card && (
            <DecisionCardView
              messageId={convergeMessage.id}
              card={synthesisVerdict.decision_card}
              briefPatch={synthesisVerdict.brief_patch}
              briefMd={briefMd}
              mode={run.mode}
              disabled={active}
              onResolve={onResolveDecision}
            />
          )}
        </div>
      )}

      {!convergeMessage && run.artifactMd && (
        <div className="attachment-warning" role="status">
          The final merge{' '}
          {!unfinishedMerge
            ? 'never started, so this'
            : unfinishedMerge.status === 'streaming'
              ? 'is running again. Until it finishes, this'
              : unfinishedMerge.status === 'error'
                ? 'failed, so this'
                : 'was stopped, so this'}{' '}
          is the team&apos;s work before it was merged. Details are under “How the team did it”.
        </div>
      )}

      {!convergeMessage && run.artifactMd && (
        <article className="message-card synthesis-card">
          <header className="message-card-header">
            <span className="agent-name-tag">Team answer</span>
          </header>
          <div className="message-card-body">
            <MarkdownView content={run.artifactMd} onExpand={onExpand} onToast={onToast} />
            <SourceList citations={citations} />
          </div>
        </article>
      )}

      {(hasDetails || unfinishedMerge) && (
        <button
          type="button"
          className="debate-strip-btn teamwork-drawer-btn"
          aria-expanded={teamworkOpen}
          onClick={() => setTeamworkOpen((v) => !v)}
        >
          <span className="teamwork-drawer-text">
            <span className="option-card-title">How the team did it</span>
            <span className="option-card-desc">{summarizeTeamwork(sections, reviews, hasAnswer)}</span>
          </span>
          <ChevronIcon size={18} className="chevron" />
        </button>
      )}

      {!hasDetails && !unfinishedMerge && (
        <WorkStrip run={run} messages={messages} onExpand={onExpand} />
      )}

      {teamworkOpen && (
        <RunWorkSection run={run} messages={messages} workItems={workItems} onExpand={onExpand} />
      )}

      {teamworkOpen && hasDetails && (
        <TeamworkDetails
          plan={plan}
          planMessages={planMessages}
          sections={sections}
          otherDrafts={otherDrafts}
          questions={runQuestions}
          failedAnswers={failedAnswers}
          reviews={reviews}
          mergedBy={convergeMessage?.kind === 'team_converge' ? moderatorLabel : null}
          unmergedText={
            convergeMessage && run.artifactMd && run.artifactMd.trim() !== convergeMessage.content.trim()
              ? run.artifactMd
              : null
          }
          onExpand={onExpand}
          onRetryMessage={onRetryMessage}
          onToast={onToast}
        />
      )}

      {unfinishedMerge && teamworkOpen && (
        <MessageCard
          message={unfinishedMerge}
          title="Final merge"
          roleOverride={`by ${unfinishedMerge.agentId ? agentName(unfinishedMerge.agentId) : 'Lead'}`}
          providerHealth={
            unfinishedMerge.agentId ? healthMap.get(unfinishedMerge.agentId) : undefined
          }
          onExpand={onExpand}
          onRetry={onRetryMessage}
          onToggleStar={onToggleStar}
          onToast={onToast}
        />
      )}
    </div>
  );
}
