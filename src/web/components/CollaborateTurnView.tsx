import { useMemo, useState } from 'react';
import type {
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RunRecord,
  RunRoundRecord,
  WorkItemRecord,
} from '../../shared/types.js';
import {
  AGENT_META,
  isRunActive,
  parseSynthesisVerdict,
  parseTeamPlan,
  teamworkStepCount,
} from '../lib/format.js';
import { DecisionCardView } from './DecisionCardView.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MarkdownView } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';
import { TeamProgressCard } from './TeamProgressCard.js';
import { VerdictBanner } from './VerdictBanner.js';

interface CollaborateTurnViewProps {
  run: RunRecord;
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  providers: ProviderHealth[];
  onExpand: (item: FullscreenContent) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent: (runId: string, agentId: ProviderId) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onResolveDecision: (messageId: string, optionId: string) => Promise<void>;
  onApplyBrief: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

export function CollaborateTurnView({
  run,
  rounds,
  messages,
  workItems,
  providers,
  onExpand,
  onRetryMessage,
  onCancelAgent,
  onToggleStar,
  onResolveDecision,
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
      return newestFirst.find((m) => m.kind === 'reply' && m.role === 'assistant') ?? null;
    }
    return null;
  }, [messages, active, unfinishedMerge]);

  const synthesisVerdict = useMemo(
    () => parseSynthesisVerdict(convergeMessage?.parsedVerdictJson),
    [convergeMessage?.parsedVerdictJson]
  );

  const planMessages = messages.filter((m) => m.kind === 'team_plan');
  const subtaskMessages = messages.filter((m) => m.kind === 'subtask' || m.kind === 'team_revision');
  const reviewMessages = messages.filter((m) => m.kind === 'team_review');
  const agentCount = Math.max(run.selectedAgents?.length ?? 0, runWorkItems.length, 1);
  const stepCount = teamworkStepCount(rounds, messages);

  const moderatorLabel = convergeMessage?.agentId
    ? AGENT_META[convergeMessage.agentId]?.name ?? 'Lead'
    : run.moderatorAgent
      ? AGENT_META[run.moderatorAgent]?.name ?? 'Lead'
      : 'Lead';

  if (active) {
    return (
      <TeamProgressCard
        run={run}
        rounds={rounds}
        messages={messages}
        workItems={workItems}
        onExpand={onExpand}
      />
    );
  }

  return (
    <div className="cards-stack">
      {run.status === 'completed_degraded' && !unfinishedMerge && (
        <div className="attachment-warning" role="status">
          Team finished with partial availability
          {run.errorMessage ? ` (${run.errorMessage})` : ''}.
        </div>
      )}

      {convergeMessage && (
        <div className="cards-stack">
          {synthesisVerdict && (
            <VerdictBanner
              verdict={synthesisVerdict}
              synthesisContent={convergeMessage.content}
              moderatorLabel={moderatorLabel}
              onApplyBrief={onApplyBrief}
              onToast={onToast}
            />
          )}

          {synthesisVerdict?.decision_card && (
            <DecisionCardView
              messageId={convergeMessage.id}
              card={synthesisVerdict.decision_card}
              disabled={active}
              onResolve={onResolveDecision}
            />
          )}

          <MessageCard
            message={convergeMessage}
            providerHealth={
              convergeMessage.agentId ? healthMap.get(convergeMessage.agentId) : undefined
            }
            isSynthesis
            roleOverride="Team answer"
            onExpand={onExpand}
            onRetry={onRetryMessage}
            onToggleStar={onToggleStar}
            onToast={onToast}
          />
        </div>
      )}

      {unfinishedMerge && (
        <div className="attachment-warning" role="status">
          The final merge{' '}
          {unfinishedMerge.status === 'streaming'
            ? 'is running again. Until it finishes, this'
            : unfinishedMerge.status === 'error'
              ? 'failed, so this'
              : 'was stopped, so this'}{' '}
          is the team&apos;s work before it was merged. Details are under Teamwork.
        </div>
      )}

      {!convergeMessage && run.artifactMd && (
        <article className="message-card synthesis-card">
          <header className="message-card-header">
            <span className="agent-name-tag">Team answer</span>
          </header>
          <div className="message-card-body">
            <MarkdownView content={run.artifactMd} onExpand={onExpand} onToast={onToast} />
          </div>
        </article>
      )}

      <button
        type="button"
        className="debate-strip-btn teamwork-drawer-btn"
        aria-expanded={teamworkOpen}
        onClick={() => setTeamworkOpen((v) => !v)}
      >
        <span>
          Teamwork ({agentCount} agents · {stepCount} steps)
        </span>
        <span>{teamworkOpen ? '▾ Hide' : '▸'}</span>
      </button>

      {teamworkOpen && (
        <div className="cards-stack teamwork-drawer">
          {plan && (
            <section className="teamwork-plan" aria-label="Work plan">
              <h3 className="teamwork-section-title">Work plan</h3>
              <p className="option-card-desc">{plan.goal}</p>
              <ul className="teamwork-plan-list">
                {plan.subtasks.map((st) => (
                  <li key={st.id}>
                    <span
                      className={`agent-dot ${AGENT_META[st.owner]?.colorClass ?? ''}`}
                      aria-hidden="true"
                    />
                    <span>
                      {AGENT_META[st.owner]?.name ?? st.owner} · {st.role} — {st.title}
                      {st.dependsOn.length > 0 &&
                        ` (after ${st.dependsOn
                          .map((id) => plan.subtasks.find((s) => s.id === id)?.title ?? id)
                          .join(', ')})`}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {planMessages.map((msg) => (
            <MessageCard
              key={msg.id}
              message={msg}
              roleOverride="Plan"
              providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
              onExpand={onExpand}
              onRetry={onRetryMessage}
              onCancelAgent={onCancelAgent}
              onToggleStar={onToggleStar}
              onToast={onToast}
            />
          ))}

          {subtaskMessages.map((msg) => (
            <MessageCard
              key={msg.id}
              message={msg}
              roleOverride={msg.kind === 'team_revision' ? 'Revision' : msg.stepRoleLabel ?? 'Subtask'}
              providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
              onExpand={onExpand}
              onRetry={onRetryMessage}
              onCancelAgent={onCancelAgent}
              onToggleStar={onToggleStar}
              onToast={onToast}
            />
          ))}

          {reviewMessages.map((msg) => (
            <MessageCard
              key={msg.id}
              message={msg}
              roleOverride="Cross-review"
              providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
              onExpand={onExpand}
              onRetry={onRetryMessage}
              onCancelAgent={onCancelAgent}
              onToggleStar={onToggleStar}
              onToast={onToast}
            />
          ))}

          {unfinishedMerge && (
            <MessageCard
              message={unfinishedMerge}
              roleOverride="Final merge"
              providerHealth={
                unfinishedMerge.agentId ? healthMap.get(unfinishedMerge.agentId) : undefined
              }
              onExpand={onExpand}
              onRetry={onRetryMessage}
              onToggleStar={onToggleStar}
              onToast={onToast}
            />
          )}

          {convergeMessage && run.artifactMd && (
            <section className="teamwork-artifact" aria-label="Assembled artifact">
              <h3 className="teamwork-section-title">Assembled artifact</h3>
              <MarkdownView content={run.artifactMd} onExpand={onExpand} onToast={onToast} />
            </section>
          )}
        </div>
      )}
    </div>
  );
}
