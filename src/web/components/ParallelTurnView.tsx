import { useMemo, useState } from 'react';
import {
  MAX_AGENTS_PER_RUN,
  type MessageRecord,
  type ProviderHealth,
  type ProviderId,
  type RunRecord,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { isRunActive, readRunRouteDecision } from '../lib/format.js';
import { canAskNow, sayOfButton } from '../lib/linked.js';
import { isInWorkspace } from '../lib/machines.js';
import { AgentMark } from './AgentMark.js';
import { AskingCosts } from './AskingCosts.js';
import { TabStrip } from './Choices.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';
import { RoutingBadge } from './RoutingBadge.js';
import { WorkStrip } from './WorkView.js';

interface ParallelTurnViewProps {
  run: RunRecord;
  messages: MessageRecord[];
  providers: ProviderHealth[];
  escalating?: boolean;
  escalateAvailable?: boolean;
  onExpand: (item: FullscreenContent) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent: (runId: string, agentId: ProviderId) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onAddAgent: (runId: string, agentId: ProviderId) => void;
  onPromoteToCouncil: (runId: string) => void;
  onEscalateToTeam?: (runId: string) => void;
  onToast: (msg: string) => void;
}

/** The card of an agent whose place another one took is left out: a line above says what happened. */
function withoutReplaced(run: RunRecord, messages: MessageRecord[]): MessageRecord[] {
  const replaced = readRunRouteDecision(run)?.insteadOf?.agent;
  if (!replaced) return messages;
  const first = messages.find((m) => m.agentId === replaced && m.status === 'error');
  return messages.filter((m) => m !== first);
}

export function ParallelTurnView({
  run,
  messages: allMessages,
  providers,
  escalating,
  escalateAvailable,
  onExpand,
  onRetryMessage,
  onCancelAgent,
  onToggleStar,
  onAddAgent,
  onPromoteToCouncil,
  onEscalateToTeam,
  onToast,
}: ParallelTurnViewProps) {
  const [selectedTab, setSelectedTab] = useState<'all' | ProviderId>('all');
  const active = isRunActive(run.status);
  const messages = useMemo(() => withoutReplaced(run, allMessages), [run, allMessages]);

  const healthMap = useMemo(
    () => new Map(providers.map((p) => [p.provider, p])),
    [providers]
  );

  const participatingAgents = useMemo(() => {
    const set = new Set<ProviderId>(run.selectedAgents);
    for (const m of messages) {
      if (m.agentId) set.add(m.agentId);
    }
    return Array.from(set);
  }, [run.selectedAgents, messages]);

  const missingAgents = useMemo(
    () =>
      participatingAgents.length < MAX_AGENTS_PER_RUN
        ? canAskNow(providers).filter((id) => !participatingAgents.includes(id))
        : [],
    [participatingAgents, providers]
  );

  const isInIt = isInWorkspace(run);
  const completedCount = messages.filter((m) => m.status === 'completed').length;
  const asksAgain = completedCount >= 2 ? sayOfButton('Work It Out', participatingAgents, providers) : null;
  // A retry writes a new answer, so the attempt before it that did not work is not shown any more.
  const answers = messages.filter(
    (m, i) =>
      m.status === 'completed' ||
      m.status === 'streaming' ||
      !messages.slice(i + 1).some((later) => later.agentId === m.agentId)
  );
  const visibleMessages =
    selectedTab === 'all' ? answers : answers.filter((m) => m.agentId === selectedTab);

  return (
    <div className="cards-stack">
      <RoutingBadge
        run={run}
        providers={providers}
        escalating={escalating}
        escalateAvailable={escalateAvailable}
        onEscalate={onEscalateToTeam}
      />

      {participatingAgents.length > 1 && (
        <TabStrip
          label="Whose answers to show"
          look="agents"
          tabs={[
            { value: 'all', label: `All (${answers.length})` },
            ...participatingAgents.map((id) => ({
              value: id,
              label: (
                <>
                  <AgentMark agentId={id} size={20} />
                  <span>{agentName(id)}</span>
                </>
              ),
            })),
          ]}
          value={selectedTab}
          onChange={setSelectedTab}
        />
      )}

      <div className={visibleMessages.length > 1 ? 'cards-stack answers-grid' : 'cards-stack'}>
        {visibleMessages.map((msg) => (
          <MessageCard
            key={msg.id}
            message={msg}
            providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
            onExpand={onExpand}
            onRetry={onRetryMessage}
            onCancelAgent={onCancelAgent}
            onToggleStar={onToggleStar}
            onToast={onToast}
          />
        ))}
      </div>

      <WorkStrip run={run} messages={allMessages} onExpand={onExpand} />

      {/* Zero-Waste Follow-Up Escalations */}
      {!active && (
        <div className="turn-followups">
          {missingAgents.length > 0 && isInIt && <span className="option-card-desc">Without the workspace:</span>}
          {missingAgents.map((agentId) => (
            <button
              key={agentId}
              type="button"
              className="pill-btn"
              aria-label={isInIt ? `Ask ${agentName(agentId)}, without the workspace` : undefined}
              onClick={() => onAddAgent(run.id, agentId)}
            >
              <AgentMark agentId={agentId} size={20} />
              + Ask {agentName(agentId)}
            </button>
          ))}

          {completedCount >= 2 && (
            <button
              type="button"
              className="pill-btn active"
              onClick={() => onPromoteToCouncil(run.id)}
            >
              Work It Out →
            </button>
          )}
          <AskingCosts agents={missingAgents} providers={providers} />
          {asksAgain && <span className="option-card-desc asking-costs">{asksAgain}</span>}
        </div>
      )}
    </div>
  );
}
