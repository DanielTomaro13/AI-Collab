import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MessageRecord,
  PlanDecision,
  ProviderHealth,
  ProviderId,
  RunRecord,
  RunRoundRecord,
  WorkItemRecord,
} from '../../shared/types.js';
import type { TeamQuestion } from '../../shared/workload.js';
import { readRunAccess } from '../lib/access.js';
import {
  AGENT_META,
  MODE_LABELS,
  getProviderChipBadge,
  groupThreadTurns,
  isRunActive,
  listAvailableAgents,
  readRunRouteDecision,
  selectDefaultAgentsFromHealth,
  type ComposerIntent,
} from '../lib/format.js';
import { CollaborateTurnView } from './CollaborateTurnView.js';
import { CouncilTurnView } from './CouncilTurnView.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';
import { ParallelTurnView } from './ParallelTurnView.js';
import type { PlanWait } from './PlanCard.js';
import { RelayTurnView } from './RelayTurnView.js';

interface FeedProps {
  load: 'loading' | 'ready' | 'failed';
  onReload: () => void;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  teamQuestions?: TeamQuestion[];
  providers: ProviderHealth[];
  escalatingRunId?: string | null;
  planWait?: PlanWait | null;
  onApplyPreset: (intent: ComposerIntent, agents: ProviderId[], samplePrompt?: string) => void;
  onExpand: (item: FullscreenContent) => void;
  onProceedRun: (runId: string) => void;
  onAddCouncilRound: (runId: string) => void;
  onSynthesizeRun: (runId: string) => void;
  onPromoteToCouncil: (runId: string) => void;
  onAddAgentToRun: (runId: string, agentId: ProviderId) => void;
  onResumeRelay: (runId: string, action: 'retry' | 'skip') => void;
  onDecidePlan: (runId: string, decision: PlanDecision) => Promise<void>;
  onStopRun: () => void;
  onEscalateToTeam: (runId: string) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent: (runId: string, agentId: ProviderId) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onResolveDecision: (messageId: string, optionId: string) => Promise<void>;
  onApplyBrief: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

/** What is read out when a run ends, if not that the answer is ready. */
const FINISHED_WORDS: Partial<Record<RunRecord['status'], string>> = {
  aborted: 'Stopped.',
  failed: 'It did not work.',
  interrupted: 'Interrupted.',
};

export function Feed({
  load,
  onReload,
  runs,
  rounds,
  messages,
  workItems,
  teamQuestions,
  providers,
  escalatingRunId,
  planWait,
  onApplyPreset,
  onExpand,
  onProceedRun,
  onAddCouncilRound,
  onSynthesizeRun,
  onPromoteToCouncil,
  onAddAgentToRun,
  onResumeRelay,
  onDecidePlan,
  onStopRun,
  onEscalateToTeam,
  onRetryMessage,
  onCancelAgent,
  onToggleStar,
  onResolveDecision,
  onApplyBrief,
  onToast,
}: FeedProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const lastTopRef = useRef(0);
  /** The run whose finished answer was put at its top: the rest below it is not news. */
  const placedRunRef = useRef<string | null>(null);
  /** True from then on until the owner scrolls or taps, because cards above it still change height. */
  const holdAnswerRef = useRef(false);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);

  const turns = useMemo(
    () => groupThreadTurns(runs, rounds, messages),
    [runs, rounds, messages]
  );

  const healthMap = useMemo(
    () => new Map(providers.map((p) => [p.provider, p])),
    [providers]
  );

  const latestRun = runs.reduce<RunRecord | null>(
    (latest, run) => (!latest || run.startedAt >= latest.startedAt ? run : latest),
    null
  );
  const latestRunId = latestRun?.id ?? null;
  const hasActiveRun = runs.some((run) => isRunActive(run.status));

  const contentSignature = useMemo(() => {
    let totalLen = 0;
    for (const m of messages) {
      totalLen += m.content.length + m.thinking.length;
    }
    const waiting = runs.filter((run) => run.status === 'waiting_steer').length;
    return `${turns.length}:${messages.length}:${totalLen}:${waiting}`;
  }, [turns.length, messages, runs]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    holdAnswerRef.current = false;
    pinnedRef.current = true;
    setHasUnseenBelow(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }, []);

  /**
   * Whether the owner is reading the newest text. New text can arrive before the browser reports a
   * scroll, so being far from the end only counts together with a move up.
   */
  const readPosition = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= 72;
    if (nearEnd) pinnedRef.current = true;
    else if (el.scrollTop < lastTopRef.current) pinnedRef.current = false;
    lastTopRef.current = el.scrollTop;
  }, []);

  /** Puts the top of the newest team answer at the top of the feed. False when it all fits below. */
  const showAnswerTop = useCallback((): boolean => {
    const el = scrollRef.current;
    const answer = el?.querySelector('.turn-block:last-of-type .synthesis-card');
    if (!el || !answer) return false;
    const top = answer.getBoundingClientRect().top - el.getBoundingClientRect().top - 10;
    if (el.scrollHeight - (el.scrollTop + top) <= el.clientHeight) return false;
    if (Math.abs(top) >= 1) el.scrollTop += top;
    lastTopRef.current = el.scrollTop;
    return true;
  }, []);

  /** Shows the newest text, unless the owner is reading further up. */
  const followEnd = useCallback(() => {
    if (holdAnswerRef.current && showAnswerTop()) return;
    readPosition();
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
    lastTopRef.current = el.scrollTop;
  }, [readPosition, showAnswerTop]);

  const releaseAnswer = () => {
    holdAnswerRef.current = false;
  };

  const handleScroll = () => {
    readPosition();
    if (pinnedRef.current && hasUnseenBelow) setHasUnseenBelow(false);
  };

  const [announcement, setAnnouncement] = useState('');
  const workingRunRef = useRef<string | null>(null);
  const latestStatus = latestRun?.status;
  useEffect(() => {
    if (isRunActive(latestStatus)) {
      holdAnswerRef.current = false;
      workingRunRef.current = latestRunId;
      setAnnouncement('');
      return;
    }
    // Only for a run that finished while the owner was here, not for one that was opened.
    if (!latestStatus || workingRunRef.current !== latestRunId) return;
    workingRunRef.current = null;
    setAnnouncement(FINISHED_WORDS[latestStatus] ?? 'The answer is ready.');

    // A team's answer appears all at once: start reading at its top instead of its end.
    if (!pinnedRef.current || latestRun?.mode !== 'collaborate' || !showAnswerTop()) return;
    pinnedRef.current = false;
    placedRunRef.current = latestRunId;
    holdAnswerRef.current = true;
  }, [latestRunId, latestStatus, latestRun?.mode, showAnswerTop]);

  const empty = turns.length === 0;
  useEffect(() => {
    if (empty) {
      pinnedRef.current = true;
      setHasUnseenBelow(false);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      return;
    }
    followEnd();
    if (!pinnedRef.current && placedRunRef.current !== latestRunId) setHasUnseenBelow(true);
  }, [contentSignature, empty, latestRunId, followEnd]);

  // The prompt box grows with its text and with the keyboard; the newest text stays in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || empty || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(followEnd);
    observer.observe(el);
    const content = new ResizeObserver(() => {
      if (holdAnswerRef.current) showAnswerTop();
    });
    if (contentRef.current) content.observe(contentRef.current);
    return () => {
      observer.disconnect();
      content.disconnect();
    };
  }, [empty, followEnd, showAnswerTop]);

  const agents = listAvailableAgents(providers);
  const defaultAgents = selectDefaultAgentsFromHealth(providers);

  return (
    <main
      ref={scrollRef}
      className="feed-container"
      onScroll={handleScroll}
      onPointerDown={releaseAnswer}
      onWheel={releaseAnswer}
      onKeyDown={releaseAnswer}
      aria-label="Conversation feed"
    >
      <span className="sr-only" role="status">
        {announcement}
      </span>
      <div className="feed-inner" ref={contentRef}>
        {empty && load === 'loading' ? (
          <p className="feed-loading" role="status">
            Loading the conversation…
          </p>
        ) : empty && load === 'failed' ? (
          <section className="empty-state">
            <h2>This conversation could not be loaded</h2>
            <p>It is stored on your Mac. It opens by itself once your Mac can be reached.</p>
            <button type="button" className="btn-secondary" onClick={onReload}>
              Try again
            </button>
          </section>
        ) : empty ? (
          <section className="empty-state">
            <img
              src="/icons/icon.svg"
              alt="AI-Collab"
              className="empty-state-logo"
              width={64}
              height={64}
            />
            <h2>Just ask</h2>
            <p>Auto picks the best agent for your question, or puts the whole team on it.</p>

            <div className="readiness-strip" role="group" aria-label="Your agents">
              {agents.map((id) => {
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
                onClick={() => onApplyPreset('council', defaultAgents)}
              >
                <span className="preset-card-title">Work It Out</span>
                <span className="preset-card-sub">They draft, criticise and settle on one answer</span>
              </button>
              <button
                type="button"
                className="preset-card"
                onClick={() => onApplyPreset('parallel', defaultAgents)}
              >
                <span className="preset-card-title">Ask Everyone</span>
                <span className="preset-card-sub">Compare their answers yourself</span>
              </button>
              <button
                type="button"
                className="preset-card"
                onClick={() => onApplyPreset('relay', defaultAgents)}
              >
                <span className="preset-card-title">Relay</span>
                <span className="preset-card-sub">One writes, the next one improves it</span>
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
                        <span>
                          {readRunRouteDecision(turn.run)?.policy === 'auto'
                            ? 'Auto'
                            : MODE_LABELS[turn.run.mode].label}
                        </span>
                        <span>·</span>
                        <span>{turn.run.quality === 'deep' ? 'Deep' : 'Fast'}</span>
                        <span>·</span>
                        <span>
                          {(turn.run.selectedAgents ?? [])
                            .map((a) => AGENT_META[a]?.shortName ?? a)
                            .join(', ')}
                        </span>
                        {readRunAccess(turn.run) && (
                          <>
                            <span>·</span>
                            <span>{readRunAccess(turn.run)}</span>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {turn.interjections.map((inj) => (
                <div key={inj.id} className="interjection-pill">
                  <span className="interjection-label">Your note</span>
                  <span>{inj.content}</span>
                </div>
              ))}

              {turn.run?.mode === 'collaborate' ? (
                <CollaborateTurnView
                  run={turn.run}
                  rounds={turn.rounds}
                  messages={turn.messages}
                  workItems={workItems}
                  questions={teamQuestions}
                  providers={providers}
                  planWait={planWait?.runId === turn.run.id ? planWait : null}
                  onDecidePlan={onDecidePlan}
                  onStopRun={onStopRun}
                  onExpand={onExpand}
                  onRetryMessage={onRetryMessage}
                  onToggleStar={onToggleStar}
                  onResolveDecision={onResolveDecision}
                  onApplyBrief={onApplyBrief}
                  onToast={onToast}
                />
              ) : turn.run?.mode === 'council' ? (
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
                  escalating={escalatingRunId === turn.run.id}
                  escalateAvailable={!hasActiveRun && turn.run.id === latestRunId}
                  onExpand={onExpand}
                  onRetryMessage={onRetryMessage}
                  onCancelAgent={onCancelAgent}
                  onToggleStar={onToggleStar}
                  onAddAgent={onAddAgentToRun}
                  onPromoteToCouncil={onPromoteToCouncil}
                  onEscalateToTeam={onEscalateToTeam}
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
          ↓ New text
        </button>
      )}
    </main>
  );
}
