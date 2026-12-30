import { useMemo, useState } from 'react';
import type {
  DecisionOption,
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RunRecord,
  RunRoundRecord,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import {
  CONSENSUS_WORDS,
  formatClock,
  isRunActive,
  joinNames,
  parseCritiqueVerdict,
  parseSynthesisVerdict,
} from '../lib/format.js';
import { AgentMark } from './AgentMark.js';
import { ChevronIcon } from './Icons.js';
import { collectCitations } from '../lib/access.js';
import { readPeers } from '../lib/council.js';
import type { DecisionProblem } from '../lib/decisions.js';
import { useNow } from '../lib/hooks.js';
import { sayOfButton, sayPlaceAndMoney } from '../lib/linked.js';
import { describeMissing } from '../lib/missing.js';
import { visibleText } from '../lib/readable.js';
import { isGivenUp } from '../lib/team.js';
import { TabStrip } from './Choices.js';
import { DecisionCardView } from './DecisionCardView.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';
import { VerdictBanner } from './VerdictBanner.js';
import { RunWorkSection, WorkStrip } from './WorkView.js';

interface CouncilTurnViewProps {
  run: RunRecord;
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  providers: ProviderHealth[];
  onExpand: (item: FullscreenContent) => void;
  onProceed: (runId: string) => void;
  onAddRound: (runId: string) => void;
  onSynthesize: (runId: string) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent: (runId: string, agentId: ProviderId) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onResolveDecision: (messageId: string, option: DecisionOption) => Promise<DecisionProblem | null>;
  /** What the Room Brief says now. */
  briefMd?: string;
  onApplyBrief: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

function countOf(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function CouncilTurnView({
  run,
  rounds,
  messages,
  providers,
  onExpand,
  onProceed,
  onAddRound,
  onSynthesize,
  onRetryMessage,
  onCancelAgent,
  onToggleStar,
  onResolveDecision,
  briefMd,
  onApplyBrief,
  onToast,
}: CouncilTurnViewProps) {
  const active = isRunActive(run.status);
  const [debateExpanded, setDebateExpanded] = useState(false);
  const [selectedAgentTab, setSelectedAgentTab] = useState<'all' | ProviderId>('all');
  const now = useNow(active);

  const healthMap = useMemo(
    () => new Map(providers.map((p) => [p.provider, p])),
    [providers]
  );

  const { r1Messages, critiqueMessages, synthesisMessage } = useMemo(() => {
    const r1: MessageRecord[] = [];
    const critiques: MessageRecord[] = [];
    let synth: MessageRecord | null = null;

    for (const m of messages) {
      if (m.kind === 'synthesis') {
        synth = m;
      } else if (m.kind === 'critique') {
        critiques.push(m);
      } else {
        r1.push(m);
      }
    }
    return { r1Messages: r1, critiqueMessages: critiques, synthesisMessage: synth };
  }, [messages]);

  const describeCritique = (msg: MessageRecord) => {
    const names = Object.values(readPeers(msg, messages, rounds)).map((id) => agentName(id));
    return names.length > 0 ? `Checks ${joinNames(names, 'and')}` : 'Critique';
  };

  const synthesisVerdict = useMemo(
    () => parseSynthesisVerdict(synthesisMessage?.parsedVerdictJson),
    [synthesisMessage?.parsedVerdictJson]
  );

  // One more round asks everybody again, and a new final answer only its writer.
  const writer = synthesisMessage?.agentId ? [synthesisMessage.agentId] : [];
  const asksCompanies = sayPlaceAndMoney(writer, providers)
    ? sayPlaceAndMoney([...new Set([...run.selectedAgents, ...writer])], providers)
    : sayOfButton('One more round', run.selectedAgents, providers);

  const r1CompletedCount = r1Messages.filter((m) => m.status === 'completed').length;
  const r1StreamingCount = r1Messages.filter((m) => m.status === 'streaming').length;
  const totalAgents = Math.max(run.selectedAgents.length, r1Messages.length);

  const critiqueRound = rounds.find((r) => r.roundKind === 'critique' || r.roundKind === 'rebuttal');
  const synthRound = rounds.find((r) => r.roundKind === 'synthesis');

  const canProceedWithSubset =
    active &&
    !critiqueRound &&
    r1CompletedCount >= 2 &&
    r1StreamingCount >= 1;

  // Build Tier 2 concise debate summary text
  const debateSummaryText = useMemo(() => {
    const parts: string[] = [];
    const drafts = r1Messages.filter((m) => !isGivenUp(m));
    const critiques = critiqueMessages.filter((m) => !isGivenUp(m));
    if (drafts.length > 0) parts.push(countOf(drafts.length, 'draft'));
    if (critiques.length > 0) parts.push(countOf(critiques.length, 'critique'));
    const revisers = critiques
      .filter((m) => {
        const v = parseCritiqueVerdict(m.parsedVerdictJson);
        return v && (v.stance === 'revised' || v.stance === 'merged');
      })
      .map((m) => (m.agentId ? agentName(m.agentId) : 'An agent'));
    if (revisers.length > 0) {
      parts.push(`${joinNames([...new Set(revisers)])} changed their view`);
    }
    return parts.join(' · ');
  }, [r1Messages, critiqueMessages]);

  const participantAgents = useMemo(() => {
    const set = new Set<ProviderId>(run.selectedAgents);
    for (const m of [...r1Messages, ...critiqueMessages]) {
      if (m.agentId) set.add(m.agentId);
    }
    return Array.from(set);
  }, [run.selectedAgents, r1Messages, critiqueMessages]);

  const filterByTab = (list: MessageRecord[]) =>
    selectedAgentTab === 'all'
      ? list
      : list.filter((m) => m.agentId === selectedAgentTab);

  const moderatorLabel = synthesisMessage?.agentId
    ? agentName(synthesisMessage.agentId)
    : run.moderatorAgent
      ? agentName(run.moderatorAgent)
      : 'Moderator';

  // Asked for one more round, the answer so far stays above it.
  const answerFirst =
    !active ||
    critiqueMessages.some((m) => synthesisMessage && m.createdAt > synthesisMessage.createdAt);
  const showTier3 = active || debateExpanded || !synthesisMessage;
  const missing = describeMissing(run, messages);

  /** The finished work, how much the agents agree on it, and then what is left to decide. */
  const answerTier =
    synthesisMessage && (
      <div className="cards-stack">
        <MessageCard
          message={synthesisMessage}
          providerHealth={
            synthesisMessage.agentId ? healthMap.get(synthesisMessage.agentId) : undefined
          }
          isSynthesis
          roleOverride={
            [synthesisVerdict && CONSENSUS_WORDS[synthesisVerdict.consensus], synthesisMessage.stepRoleLabel]
              .filter(Boolean)
              .join(' · ') || undefined
          }
          citations={collectCitations(messages)}
          onExpand={onExpand}
          onRetry={onRetryMessage}
          onToggleStar={onToggleStar}
          onToast={onToast}
        />

        {synthesisVerdict && (
          <VerdictBanner
            verdict={synthesisVerdict}
            synthesisContent={visibleText(synthesisMessage)}
            moderatorLabel={moderatorLabel}
            briefMd={briefMd}
            onApplyBrief={onApplyBrief}
            onToast={onToast}
          />
        )}

        {synthesisVerdict?.decision_card && (
          <DecisionCardView
            messageId={synthesisMessage.id}
            card={synthesisVerdict.decision_card}
            briefPatch={synthesisVerdict.brief_patch}
            briefMd={briefMd}
            mode={run.mode}
            disabled={active}
            onResolve={onResolveDecision}
          />
        )}
      </div>
    );

  /** What each agent wrote, first the drafts and then what they said about them. */
  const debateTier =
    showTier3 && (r1Messages.length > 0 || critiqueMessages.length > 0) && (
      <div className="cards-stack">
        {participantAgents.length > 1 && (
          <TabStrip
            label="Whose texts to show"
            look="agents"
            tabs={[
              { value: 'all', label: 'All' },
              ...participantAgents.map((id) => ({
                value: id,
                label: (
                  <>
                    <AgentMark agentId={id} size={20} />
                    <span>{agentName(id)}</span>
                  </>
                ),
              })),
            ]}
            value={selectedAgentTab}
            onChange={setSelectedAgentTab}
          />
        )}

        {filterByTab(r1Messages).length > 0 && (
          <div className="cards-stack answers-grid">
            {filterByTab(r1Messages).map((msg) => (
              <MessageCard
                key={msg.id}
                message={msg}
                roleOverride="Draft"
                providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
                onExpand={onExpand}
                onRetry={onRetryMessage}
                onCancelAgent={onCancelAgent}
                onToggleStar={onToggleStar}
                onToast={onToast}
              />
            ))}
          </div>
        )}

        {filterByTab(critiqueMessages).length > 0 && (
          <div className="cards-stack answers-grid">
            {filterByTab(critiqueMessages).map((msg) => (
              <MessageCard
                key={msg.id}
                message={msg}
                roleOverride={describeCritique(msg)}
                providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
                onExpand={onExpand}
                onRetry={onRetryMessage}
                onCancelAgent={onCancelAgent}
                onToggleStar={onToggleStar}
                onToast={onToast}
              />
            ))}
          </div>
        )}
      </div>
    );

  return (
    <div className="cards-stack">
      {/* Active Council Sticky Stepper */}
      {active && (
        <div className="council-stepper">
          <span className="sr-only" role="status">
            {synthRound
              ? 'Writing the final answer'
              : critiqueRound
                ? "Checking each other's drafts"
                : `Drafts: ${r1CompletedCount} of ${totalAgents} done`}
          </span>
          <div className="council-stepper-top">
            <div className="stepper-steps">
              <span
                className={
                  critiqueRound
                    ? 'stepper-step done'
                    : 'stepper-step active'
                }
              >
                Drafts {r1CompletedCount}/{totalAgents}
              </span>
              <span className="stepper-arrow">→</span>
              <span
                className={
                  synthRound
                    ? 'stepper-step done'
                    : critiqueRound
                      ? 'stepper-step active'
                      : 'stepper-step'
                }
              >
                Critique
              </span>
              <span className="stepper-arrow">→</span>
              <span className={synthRound ? 'stepper-step active' : 'stepper-step'}>
                Final answer
              </span>
              <span className="option-card-desc" aria-hidden="true">
                · {formatClock(now - run.startedAt)}
              </span>
            </div>

            {canProceedWithSubset && (
              <button
                type="button"
                className="pill-btn active"
                onClick={() => onProceed(run.id)}
              >
                Go on with {r1CompletedCount}
              </button>
            )}
          </div>
        </div>
      )}

      {missing && (
        <div className="attachment-warning" role="status">
          {missing}
        </div>
      )}

      {answerFirst && answerTier}

      {/* Manual Synthesis fallback button if council finished/failed without synthesis */}
      {!active && !synthesisMessage && r1CompletedCount >= 1 && (
        <div className="turn-followups">
          <button
            type="button"
            className="btn-primary"
            onClick={() => onSynthesize(run.id)}
          >
            Write the final answer
          </button>
        </div>
      )}

      {/* TIER 2: 1-Tap Debate Summary Strip (when Synthesis exists and run finished) */}
      {!active && synthesisMessage && (r1Messages.length > 0 || critiqueMessages.length > 0) && (
        <button
          type="button"
          className="debate-strip-btn teamwork-drawer-btn"
          aria-expanded={debateExpanded}
          onClick={() => setDebateExpanded((v) => !v)}
        >
          <span className="teamwork-drawer-text">
            <span className="option-card-title">How they got there</span>
            <span className="option-card-desc">{debateSummaryText}</span>
          </span>
          <ChevronIcon size={18} className="chevron" />
        </button>
      )}

      {!active && synthesisMessage && debateExpanded && (
        <RunWorkSection run={run} messages={messages} onExpand={onExpand} />
      )}

      {debateTier}

      {/* While they work, everything stands in the order it is written */}
      {!answerFirst && answerTier}

      {(active || !synthesisMessage) && (
        <WorkStrip run={run} messages={messages} onExpand={onExpand} />
      )}

      {/* Post-Council Follow-Up Actions */}
      {!active && synthesisMessage && (
        <div className="turn-followups">
          <button
            type="button"
            className="pill-btn"
            onClick={() => onAddRound(run.id)}
          >
            One more round
          </button>
          <button
            type="button"
            className="pill-btn"
            onClick={() => onSynthesize(run.id)}
          >
            Write the final answer again
          </button>
          {asksCompanies && <span className="option-card-desc asking-costs">{asksCompanies}</span>}
        </div>
      )}
    </div>
  );
}
