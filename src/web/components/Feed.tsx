import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PROVIDER_IDS,
  type MessageRecord,
  type ProviderHealth,
  type ProviderId,
  type RunMode,
  type RunRecord,
  type RunRoundRecord,
} from '../../shared/types.js';
import {
  AGENT_META,
  MODE_LABELS,
  getProviderChipBadge,
  groupThreadTurns,
} from '../lib/format.js';
import { CouncilTurnView } from './CouncilTurnView.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';
import { ParallelTurnView } from './ParallelTurnView.js';
import { RelayTurnView } from './RelayTurnView.js';

interface FeedProps {
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  providers: ProviderHealth[];
  onApplyPreset: (mode: RunMode, agents: ProviderId[], samplePrompt?: string) => void;
  onExpand: (item: FullscreenContent) => void;
  onProceedRun: (runId: string) => void;
  onAddCouncilRound: (runId: string) => void;
  onSynthesizeRun: (runId: string) => void;
  onPromoteToCouncil: (runId: string) => void;
  onAddAgentToRun: (runId: string, agentId: ProviderId) => void;
  onResumeRelay: (runId: string, action: 'retry' | 'skip') => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent: (runId: string, agentId: ProviderId) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onResolveDecision: (messageId: string, optionId: string) => Promise<void>;
  onApplyBrief: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

export function Feed({
  runs,
  rounds,
  messages,
  providers,
  onApplyPreset,
  onExpand,
  onProceedRun,
  onAddCouncilRound,
  onSynthesizeRun,
  onPromoteToCouncil,
  onAddAgentToRun,
  onResumeRelay,
  onRetryMessage,
  onCancelAgent,
  onToggleStar,
  onResolveDecision,
  onApplyBrief,
  onToast,
}: FeedProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);

  const turns = useMemo(
    () => groupThreadTurns(runs, rounds, messages),
    [runs, rounds, messages]
  );

  const healthMap = useMemo(
    () => new Map(providers.map((p) => [p.provider, p])),
    [providers]
  );

  const contentSignature = useMemo(() => {
    let totalLen = 0;
    for (const m of messages) {
      totalLen += m.content.length + m.thinking.length;
    }
    return `${turns.length}:${messages.length}:${totalLen}`;
  }, [turns.length, messages]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setHasUnseenBelow(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }, []);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom <= 72;
    pinnedRef.current = isNearBottom;
    if (isNearBottom && hasUnseenBelow) {
      setHasUnseenBelow(false);
    }
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    } else if (turns.length > 0) {
      setHasUnseenBelow(true);
    }
  }, [contentSignature, turns.length]);

  return (
    <main
      ref={scrollRef}
      className="feed-container"
      onScroll={handleScroll}
      aria-label="Conversation feed"
    >
      <div className="feed-inner">
        {turns.length === 0 ? (
          <section className="empty-state">
            <img
              src="/icons/icon.svg"
              alt="AI-Collab"
              className="empty-state-logo"
              width={64}
              height={64}
            />
            <h2>Collaborate across all 3 AIs</h2>
            <p>
              Toggle Antigravity, Claude, and Grok below to ask in parallel, run a 3-round
              anti-sycophancy Council debate, or hand off in a Relay.
            </p>

            <div className="readiness-strip" aria-label="Agent readiness">
              {PROVIDER_IDS.map((id) => {
                const h = healthMap.get(id);
                const badge = getProviderChipBadge(h);
                return (
                  <span key={id} className="readiness-pill">
                    <span className={`chip-status-dot ${badge.statusClass}`} />
                    <span>{AGENT_META[id].name}</span>
                    {badge.badgeText && <span className="role-pill">{badge.badgeText}</span>}
                  </span>
                );
              })}
            </div>

            <div className="preset-grid">
              <button
                type="button"
                className="preset-card"
                onClick={() => onApplyPreset('council', ['antigravity', 'claude', 'grok'])}
              >
                <span className="preset-card-title">Work It Out (Council)</span>
                <span className="preset-card-sub">3 drafts → cross-critique → verdict</span>
              </button>
              <button
                type="button"
                className="preset-card"
                onClick={() => onApplyPreset('parallel', ['antigravity', 'claude', 'grok'])}
              >
                <span className="preset-card-title">Ask All 3 (Parallel)</span>
                <span className="preset-card-sub">Compare answers side-by-side</span>
              </button>
              <button
                type="button"
                className="preset-card"
                onClick={() => onApplyPreset('relay', ['antigravity', 'claude', 'grok'])}
              >
                <span className="preset-card-title">Relay Handoff</span>
                <span className="preset-card-sub">Draft → Critique → Refine</span>
              </button>
            </div>
          </section>
        ) : (
          turns.map((turn) => (
            <section key={turn.key} className="turn-block">
              {turn.promptMessage && (
                <div className="user-bubble-wrap">
                  <div className="user-bubble">
                    <div>{turn.promptMessage.content}</div>
                    {turn.run && (
                      <div className="user-bubble-meta">
                        <span>{MODE_LABELS[turn.run.mode].label}</span>
                        <span>·</span>
                        <span>{turn.run.quality === 'deep' ? 'Deep' : 'Fast'}</span>
                        <span>·</span>
                        <span>
                          {turn.run.selectedAgents.map((a) => AGENT_META[a].shortName).join(', ')}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {turn.interjections.map((inj) => (
                <div key={inj.id} className="interjection-pill">
                  <span className="interjection-label">Steer Note</span>
                  <span>{inj.content}</span>
                </div>
              ))}

              {turn.run?.mode === 'council' ? (
                <CouncilTurnView
                  run={turn.run}
                  rounds={turn.rounds}
                  messages={turn.messages}
                  providers={providers}
                  onExpand={onExpand}
                  onProceed={onProceedRun}
                  onAddRound={onAddCouncilRound}
                  onSynthesize={onSynthesizeRun}
                  onRetryMessage={onRetryMessage}
                  onCancelAgent={onCancelAgent}
                  onToggleStar={onToggleStar}
                  onResolveDecision={onResolveDecision}
                  onApplyBrief={onApplyBrief}
                  onToast={onToast}
                />
              ) : turn.run?.mode === 'relay' ? (
                <RelayTurnView
                  run={turn.run}
                  messages={turn.messages}
                  providers={providers}
                  onExpand={onExpand}
                  onRetryMessage={onRetryMessage}
                  onCancelAgent={onCancelAgent}
                  onToggleStar={onToggleStar}
                  onResumeRelay={onResumeRelay}
                  onToast={onToast}
                />
              ) : turn.run ? (
                <ParallelTurnView
                  run={turn.run}
                  messages={turn.messages}
                  providers={providers}
                  onExpand={onExpand}
                  onRetryMessage={onRetryMessage}
                  onCancelAgent={onCancelAgent}
                  onToggleStar={onToggleStar}
                  onAddAgent={onAddAgentToRun}
                  onPromoteToCouncil={onPromoteToCouncil}
                  onToast={onToast}
                />
              ) : (
                turn.messages.map((msg) => (
                  <MessageCard
                    key={msg.id}
                    message={msg}
                    providerHealth={msg.agentId ? healthMap.get(msg.agentId) : undefined}
                    onExpand={onExpand}
                    onToggleStar={onToggleStar}
                    onToast={onToast}
                  />
                ))
              )}
            </section>
          ))
        )}
      </div>

      {hasUnseenBelow && (
        <button
          type="button"
          className="live-updates-pill"
          onClick={() => scrollToBottom(true)}
        >
          ↓ Live updates
        </button>
      )}
    </main>
  );
}
