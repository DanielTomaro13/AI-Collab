import { useMemo, useState } from 'react';
import type {
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RunRecord,
} from '../../shared/types.js';
import { AGENT_META, isRunActive, listAvailableAgents } from '../lib/format.js';
import { AgentMark } from './AgentMark.js';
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

export function ParallelTurnView({
  run,
  messages,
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
    () => listAvailableAgents(providers).filter((id) => !participatingAgents.includes(id)),
    [participatingAgents, providers]
  );

  const completedCount = messages.filter((m) => m.status === 'completed').length;
  // A retry writes a new answer, so the attempt before it that did not work is not shown any more.
  const answers = messages.filter(
    (m, i) =>
      (m.status !== 'error' && m.status !== 'aborted') ||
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
        <div className="agent-tabs" role="tablist" aria-label="Whose answers to show">
          <button
            type="button"
            role="tab"
            aria-selected={selectedTab === 'all'}
            className={selectedTab === 'all' ? 'agent-tab-btn active' : 'agent-tab-btn'}
            onClick={() => setSelectedTab('all')}
          >
            All ({answers.length})
          </button>
          {participatingAgents.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={selectedTab === id}
              className={selectedTab === id ? 'agent-tab-btn active' : 'agent-tab-btn'}
              onClick={() => setSelectedTab(id)}
            >
              <AgentMark agentId={id} size={20} />
              <span>{AGENT_META[id].name}</span>
            </button>
          ))}
        </div>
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

      <WorkStrip run={run} messages={messages} onExpand={onExpand} />

      {/* Zero-Waste Follow-Up Escalations */}
      {!active && (
        <div className="turn-followups">
          {missingAgents.map((agentId) => (
            <button
              key={agentId}
              type="button"
              className="pill-btn"
              onClick={() => onAddAgent(run.id, agentId)}
            >
              <AgentMark agentId={agentId} size={20} />
              + Ask {AGENT_META[agentId].name}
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
        </div>
      )}
    </div>
  );
}
