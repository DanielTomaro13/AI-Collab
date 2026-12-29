import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AttachmentInfo,
  DecisionOption,
  MessageRecord,
  PlanDecision,
  ProviderHealth,
  ProviderId,
  RunRecord,
  RunRoundRecord,
  WorkItemRecord,
} from '../../shared/types.js';
import type { AccessOverview } from '../../shared/access.js';
import { readRunTeam, type SavedTeam } from '../../shared/saved-teams.js';
import { endedEarly } from '../../shared/again.js';
import type { ChangeSet } from '../../shared/changes.js';
import { isTextFile } from '../../shared/text-files.js';
import type { TeamQuestion } from '../../shared/workload.js';
import { readRunAccess } from '../lib/access.js';
import type { OtherAgents } from '../lib/again.js';
import { isWaiting } from '../lib/changes.js';
import type { DecisionProblem } from '../lib/decisions.js';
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
  type TurnGroup,
} from '../lib/format.js';
import { describeWriter, type FoundMessage } from '../lib/find.js';
import { useFoundMessage } from '../lib/found-message.js';
import { useStableCallbacks } from '../lib/hooks.js';
import { visibleText } from '../lib/readable.js';
import { formatCount } from '../lib/work.js';
import { ChangesCard, type ChangeCardActions } from './ChangesCard.js';
import { CollaborateTurnView } from './CollaborateTurnView.js';
import { CouncilTurnView } from './CouncilTurnView.js';
import { BrokenConversation, BrokenTurn, ErrorBoundary } from './ErrorBoundary.js';
import type { FullscreenContent } from './MarkdownView.js';
import { MessageCard } from './MessageCard.js';
import { MyTeams } from './MyTeams.js';
import { OwnMessageMenu } from './OwnMessageMenu.js';
import { ParallelTurnView } from './ParallelTurnView.js';
import type { PlanWait } from './PlanCard.js';
import { RelayTurnView } from './RelayTurnView.js';
import { SentFiles } from './SentFiles.js';
import { SentPictures } from './SentPictures.js';
import { StandInLine } from './StandInLine.js';
import { TryAgain } from './TryAgain.js';
import { UnsentAnswers } from './UnsentAnswers.js';

/** What the owner can do inside of one turn. */
interface TurnActions extends ChangeCardActions {
  onExpand: (item: FullscreenContent) => void;
  onProceedRun: (runId: string) => void;
  onAddCouncilRound: (runId: string) => void;
  onSynthesizeRun: (runId: string) => void;
  onPromoteToCouncil: (runId: string) => void;
  onAddAgentToRun: (runId: string, agentId: ProviderId) => void;
  onResumeRelay: (runId: string, action: 'retry' | 'skip') => void;
  onDecidePlan: (runId: string, decision: PlanDecision) => Promise<boolean>;
  onHoldPlan: (runId: string, asked: boolean) => Promise<void>;
  onSendNote: (text: string) => Promise<boolean>;
  onPutInBox: (text: string) => void;
  onStopRun: () => void;
  onEscalateToTeam: (runId: string) => void;
  /** Tries a run again that ended early. */
  onTryAgain: (runId: string) => Promise<void>;
  onChangeMessage: (message: MessageRecord, run: RunRecord | null) => void;
  onAskOther: (runId: string, agentId: ProviderId, how: OtherAgents['how']) => void;
  onRetryMessage: (messageId: string, viaApi?: boolean) => void;
  onCancelAgent: (runId: string, agentId: ProviderId) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onResolveDecision: (messageId: string, option: DecisionOption) => Promise<DecisionProblem | null>;
  onApplyBrief: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

interface FeedProps extends TurnActions {
  load: 'loading' | 'ready' | 'failed';
  onReload: () => void;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  /** Every picture the owner sent in this conversation. */
  pictures: AttachmentInfo[];
  workItems: WorkItemRecord[];
  teamQuestions?: TeamQuestion[];
  /** Changes to files that agents suggest in this conversation. */
  changeSets?: ChangeSet[];
  /** False while nothing can be loaded or decided. */
  changesOnline?: boolean;
  providers: ProviderHealth[];
  escalatingRunId?: string | null;
  planWait?: PlanWait | null;
  teams?: SavedTeam[];
  chosenTeamId?: string | null;
  access?: AccessOverview | null;
  onChooseTeam: (team: SavedTeam) => void;
  onOpenTeams: () => void;
  /** The message to show, after a tap on it in the search. */
  found?: FoundMessage | null;
  /** What the Room Brief says now. */
  briefMd?: string;
  onApplyPreset: (intent: ComposerIntent, agents: ProviderId[], samplePrompt?: string) => void;
}

const PRESETS: ReadonlyArray<{ intent: ComposerIntent; title: string; text: string }> = [
  {
    intent: 'team',
    title: MODE_LABELS.collaborate.label,
    text: 'They share the work, for a plan or a long report',
  },
  {
    intent: 'council',
    title: MODE_LABELS.council.label,
    text: 'They argue it out, for a hard decision',
  },
  {
    intent: 'parallel',
    title: MODE_LABELS.parallel.label,
    text: 'You compare their answers yourself',
  },
  {
    intent: 'relay',
    title: MODE_LABELS.relay.label,
    text: 'One writes, the next one improves it',
  },
];

/** What is read out when a run ends, if not that the answer is ready. */
const FINISHED_WORDS: Partial<Record<RunRecord['status'], string>> = {
  aborted: 'Stopped.',
  failed: 'It did not work.',
  interrupted: 'Interrupted.',
};

interface TurnBlockProps extends TurnActions {
  turn: TurnGroup;
  pictures?: AttachmentInfo[];
  workItems: WorkItemRecord[];
  teamQuestions?: TeamQuestion[];
  /** The changes of this run. */
  changeSets?: ChangeSet[];
  changesOnline: boolean;
  providers: ProviderHealth[];
  access: AccessOverview | null;
  planWait: PlanWait | null;
  briefMd?: string;
  escalating: boolean;
  escalateAvailable: boolean;
  /** An answer is being written somewhere in this conversation. */
  busy: boolean;
}

/** One question with everything that was answered to it. */
const TurnBlock = memo(function TurnBlock({
  turn,
  pictures,
  workItems,
  teamQuestions,
  changeSets,
  changesOnline,
  providers,
  access,
  planWait,
  briefMd,
  escalating,
  escalateAvailable,
  busy,
  onExpand,
  onProceedRun,
  onAddCouncilRound,
  onSynthesizeRun,
  onPromoteToCouncil,
  onAddAgentToRun,
  onResumeRelay,
  onDecidePlan,
  onHoldPlan,
  onSendNote,
  onPutInBox,
  onStopRun,
  onEscalateToTeam,
  onTryAgain,
  onChangeMessage,
  onAskOther,
  onRetryMessage,
  onCancelAgent,
  onToggleStar,
  onResolveDecision,
  onApplyBrief,
  onOpenChanges,
  onUndoChanges,
  onRecoverChanges,
  onToast,
}: TurnBlockProps) {
  const sentPictures = pictures?.filter((sent) => !isTextFile(sent)) ?? [];
  const sentFiles = pictures?.filter(isTextFile) ?? [];
  return (
    <section className="turn-block" data-turn-id={turn.run?.id}>
      {turn.promptMessage && (
        <div className="user-bubble-wrap">
          <OwnMessageMenu
            message={turn.promptMessage}
            run={turn.run ?? null}
            answers={turn.messages}
            providers={providers}
            busy={busy}
            onChange={onChangeMessage}
            onAsk={onAskOther}
            onToast={onToast}
          />
          <div className="user-bubble" data-message-id={turn.promptMessage.id}>
            {sentPictures.length > 0 && <SentPictures pictures={sentPictures} onExpand={onExpand} />}
            {sentFiles.length > 0 && <SentFiles files={sentFiles} onExpand={onExpand} />}
            <div>{turn.promptMessage.content}</div>
            {turn.run && (
              <div className="user-bubble-meta">
                {readRunTeam(turn.run) && (
                  <>
                    <span>{readRunTeam(turn.run)?.name}</span>
                    <span>·</span>
                  </>
                )}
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
                    .map((a) => AGENT_META[a]?.name ?? a)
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
        <div key={inj.id} className="interjection-pill" data-message-id={inj.id}>
          <span className="interjection-label">Your note</span>
          <span>{inj.content}</span>
        </div>
      ))}

      {turn.run && <StandInLine run={turn.run} />}
      {turn.run && <UnsentAnswers run={turn.run} onSendNote={onSendNote} onPutInBox={onPutInBox} />}

      {turn.run?.mode === 'collaborate' ? (
        <CollaborateTurnView
          run={turn.run}
          rounds={turn.rounds}
          messages={turn.messages}
          workItems={workItems}
          questions={teamQuestions}
          providers={providers}
          planWait={planWait}
          onDecidePlan={onDecidePlan}
          onHoldPlan={onHoldPlan}
          onStopRun={onStopRun}
          onExpand={onExpand}
          onRetryMessage={onRetryMessage}
          onToggleStar={onToggleStar}
          onResolveDecision={onResolveDecision}
          briefMd={briefMd}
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
          briefMd={briefMd}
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
          escalating={escalating}
          escalateAvailable={escalateAvailable}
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
            providerHealth={providers.find((p) => p.provider === msg.agentId)}
            onExpand={onExpand}
            onToggleStar={onToggleStar}
            onToast={onToast}
          />
        ))
      )}

      {changeSets?.map((set) => (
        <ErrorBoundary key={set.id} fallback={null} drawn={set}>
          <ChangesCard
            set={set}
            isRest={set.status === 'open' && changeSets.some((other) => other.status === 'applied')}
            online={changesOnline}
            onOpenChanges={onOpenChanges}
            onUndoChanges={onUndoChanges}
            onRecoverChanges={onRecoverChanges}
          />
        </ErrorBoundary>
      ))}

      {turn.run && turn.run.mode !== 'parallel' && escalateAvailable && endedEarly(turn.run.status) && (
        <TryAgain run={turn.run} messages={turn.messages} access={access} onTryAgain={onTryAgain} />
      )}
    </section>
  );
});

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

/** Hands out the same turn as before when nothing in it changed, so it is not drawn again. */
function useTurns(
  runs: RunRecord[],
  rounds: RunRoundRecord[],
  messages: MessageRecord[]
): TurnGroup[] {
  const beforeRef = useRef<TurnGroup[]>([]);
  return useMemo(() => {
    const before = new Map(beforeRef.current.map((turn) => [turn.key, turn]));
    const turns = groupThreadTurns(runs, rounds, messages).map((turn) => {
      const old = before.get(turn.key);
      const same =
        old &&
        old.run === turn.run &&
        old.promptMessage === turn.promptMessage &&
        sameItems(old.rounds, turn.rounds) &&
        sameItems(old.messages, turn.messages) &&
        sameItems(old.interjections, turn.interjections);
      return same ? old : turn;
    });
    beforeRef.current = turns;
    return turns;
  }, [runs, rounds, messages]);
}

const NO_TEAMS: SavedTeam[] = [];
/** Closer to the end than this counts as being there. */
const NEAR_END_PX = 72;

const FeedView = memo(function FeedView({
  load,
  onReload,
  runs,
  rounds,
  messages,
  pictures,
  workItems,
  teamQuestions,
  changeSets,
  changesOnline = false,
  providers,
  escalatingRunId,
  planWait,
  teams = NO_TEAMS,
  chosenTeamId = null,
  access = null,
  onChooseTeam,
  onOpenTeams,
  found = null,
  briefMd,
  onApplyPreset,
  ...actions
}: FeedProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  /** Shows what is new, unless the owner moved up to read. */
  const pinnedRef = useRef(true);
  /** The owner went to the end, so the text is followed there. Otherwise the question stays on screen. */
  const toTheEndRef = useRef(false);
  const lastTopRef = useRef(0);
  /** The run whose finished answer was put at its top: the rest below it is not news. */
  /** The run whose plan was brought into view. */
  const shownPlanRef = useRef<string | null>(null);
  const placedRunRef = useRef<string | null>(null);
  /** True from then on until the owner scrolls or taps, because cards above it still change height. */
  const holdAnswerRef = useRef(false);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);

  const { keepFound, releaseFound } = useFoundMessage({
    feedRef: scrollRef,
    found,
    messages,
    onOpenText: (message, terms) =>
      actions.onExpand({
        kind: 'markdown',
        title: describeWriter(message),
        markdown: visibleText(message),
        messageId: message.id,
        terms,
      }),
  });

  const turns = useTurns(runs, rounds, messages);
  const picturesOf = useMemo(() => {
    const byMessage = new Map<string, AttachmentInfo[]>();
    for (const picture of pictures) {
      byMessage.set(picture.messageId, [...(byMessage.get(picture.messageId) ?? []), picture]);
    }
    return byMessage;
  }, [pictures]);

  const changesOf = useMemo(() => {
    const byRun = new Map<string, ChangeSet[]>();
    // What still waits comes last, next to the message box.
    const inOrder = [...(changeSets ?? [])].sort(
      (a, b) => Number(a.status === 'open') - Number(b.status === 'open') || a.number - b.number,
    );
    for (const set of inOrder) byRun.set(set.runId, [...(byRun.get(set.runId) ?? []), set]);
    return byRun;
  }, [changeSets]);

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
      // A message without its text only breaks its own turn.
      totalLen += (m.content ?? '').length + (m.thinking ?? '').length;
    }
    // An error box or a paused run changes what is on screen without any new text.
    const statuses = [...runs, ...messages].map((item) => item.status).join();
    return `${turns.length}:${messages.length}:${totalLen}:${statuses}`;
  }, [turns.length, messages, runs]);

  const releaseAnswer = useCallback(() => {
    holdAnswerRef.current = false;
    releaseFound();
  }, [releaseFound]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    releaseAnswer();
    pinnedRef.current = true;
    toTheEndRef.current = true;
    setHasUnseenBelow(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }, [releaseAnswer]);

  /**
   * Whether the owner is reading the newest text. New text can arrive before the browser reports a
   * scroll, so being far from the end only counts together with a move up.
   */
  const readPosition = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END_PX;
    if (nearEnd) {
      pinnedRef.current = true;
      if (el.scrollTop > lastTopRef.current) toTheEndRef.current = true;
    } else if (el.scrollTop < lastTopRef.current) {
      pinnedRef.current = false;
      toTheEndRef.current = false;
    }
    lastTopRef.current = el.scrollTop;
  }, []);

  /**
   * Puts the top of the newest final answer at the top of the feed. It moves above everything that
   * led to it. False when there is none, or when it fits on the screen with the rest.
   */
  const showAnswerTop = useCallback((): boolean => {
    const el = scrollRef.current;
    const answer = el?.querySelector('.turn-block:last-of-type')?.querySelector('.verdict-banner, .synthesis-card');
    if (!el || !answer) return false;
    const top = answer.getBoundingClientRect().top - el.getBoundingClientRect().top - 10;
    if (el.scrollHeight - (el.scrollTop + top) <= el.clientHeight) return false;
    if (Math.abs(top) >= 1) el.scrollTop += top;
    lastTopRef.current = el.scrollTop;
    return true;
  }, []);

  /** Puts the top of the plan that waits for the owner at the top of the feed. */
  const showPlanTop = useCallback((smooth = false): boolean => {
    const el = scrollRef.current;
    const card = el?.querySelector('.turn-block:last-of-type')?.querySelector('.plan-card');
    if (!el || !card) return false;
    const top = el.scrollTop + card.getBoundingClientRect().top - el.getBoundingClientRect().top - 10;
    el.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    if (!smooth) lastTopRef.current = el.scrollTop;
    return true;
  }, []);

  // A paused run waits for buttons at its end, a plan is read from its top.
  const needsOwner = latestRun?.status === 'paused_on_error';
  const planWaits = latestRun?.status === 'waiting_steer';

  /**
   * Shows new text until the question reaches the top of the screen. From there the owner reads
   * down at their own pace, unless they went to the end themselves.
   */
  const follow = useCallback(() => {
    if (keepFound()) {
      pinnedRef.current = false;
      toTheEndRef.current = false;
      lastTopRef.current = scrollRef.current?.scrollTop ?? 0;
      return;
    }
    if (holdAnswerRef.current && showAnswerTop()) return;
    readPosition();
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    if (planWaits) {
      // Once is enough: from there the owner goes through it at their own pace.
      if (shownPlanRef.current === latestRunId || !showPlanTop()) return;
      shownPlanRef.current = latestRunId;
      setHasUnseenBelow(false);
      return;
    }
    let target = el.scrollHeight - el.clientHeight;
    const question = el.querySelector('.turn-block:last-of-type');
    if (question && !toTheEndRef.current && !needsOwner) {
      const top = question.getBoundingClientRect().top - el.getBoundingClientRect().top;
      target = Math.min(target, el.scrollTop + top - 12);
    }
    if (target > el.scrollTop) el.scrollTop = target;
    lastTopRef.current = el.scrollTop;
  }, [readPosition, showAnswerTop, showPlanTop, needsOwner, planWaits, latestRunId, keepFound]);

  const handleScroll = () => {
    readPosition();
    const el = scrollRef.current;
    if (!el || !hasUnseenBelow) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END_PX) setHasUnseenBelow(false);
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

    // The final answer moves above everything that led to it: start reading at its top.
    const mode = latestRun?.mode;
    if (!pinnedRef.current || (mode !== 'collaborate' && mode !== 'council') || !showAnswerTop()) return;
    pinnedRef.current = false;
    placedRunRef.current = latestRunId;
    holdAnswerRef.current = true;
    setHasUnseenBelow(false);
  }, [latestRunId, latestStatus, latestRun?.mode, showAnswerTop]);

  const empty = turns.length === 0;
  const lastTurnKey = turns.at(-1)?.key;
  const working = isRunActive(latestStatus);

  // Trying an answer again does not start its run again, so the answer itself says how it went.
  const endedAt = working ? null : latestRun?.finishedAt;
  const repeatedId =
    endedAt && messages.find((m) => m.status === 'streaming' && m.createdAt >= endedAt)?.id;
  const repeatedRef = useRef<string | null>(null);
  useEffect(() => {
    if (repeatedId) {
      repeatedRef.current = repeatedId;
      setAnnouncement('');
      return;
    }
    if (!repeatedRef.current) return;
    const status = messages.find((m) => m.id === repeatedRef.current)?.status;
    repeatedRef.current = null;
    if (!status || status === 'streaming') return;
    setAnnouncement(FINISHED_WORDS[status === 'error' ? 'failed' : status] ?? 'The answer is ready.');
  }, [repeatedId, messages]);

  const shownTurnRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A new question, or the last one of another conversation, is always shown.
    if (shownTurnRef.current !== lastTurnKey) {
      shownTurnRef.current = lastTurnKey;
      pinnedRef.current = true;
      toTheEndRef.current = false;
      shownPlanRef.current = null;
      setHasUnseenBelow(false);
      el.scrollTop = 0;
      lastTopRef.current = 0;
    }
    if (empty) {
      el.scrollTop = 0;
      return;
    }
    follow();
    const below = el.scrollHeight - el.scrollTop - el.clientHeight;
    const placed = keepFound() || placedRunRef.current === latestRunId;
    const news = planWaits
      ? shownPlanRef.current !== latestRunId
      : working || (!pinnedRef.current && !placed);
    if (news && below > NEAR_END_PX) setHasUnseenBelow(true);
  }, [contentSignature, empty, lastTurnKey, latestRunId, working, planWaits, follow, keepFound, found]);

  // The prompt box grows with its text and with the keyboard; the newest text stays in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || empty || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    const content = new ResizeObserver(() => {
      if (!keepFound() && holdAnswerRef.current) showAnswerTop();
    });
    if (contentRef.current) content.observe(contentRef.current);
    return () => {
      observer.disconnect();
      content.disconnect();
    };
  }, [empty, follow, showAnswerTop, keepFound]);

  // The card with changed files comes after everything else in an answer, where it is easy to miss.
  const filesToLookAt = working || !changesOnline
    ? 0
    : (changesOf.get(latestRunId ?? '') ?? []).reduce(
        (n, set) => n + (set.status === 'open' ? set.files.filter(isWaiting).length : 0),
        0,
      );
  const [filesBelow, setFilesBelow] = useState(false);
  useEffect(() => {
    const el = scrollRef.current;
    const card = filesToLookAt > 0 ? el?.querySelector('.turn-block:last-of-type .changes-card.waiting') : null;
    if (!el || !card || typeof IntersectionObserver === 'undefined') return setFilesBelow(false);
    const observer = new IntersectionObserver(
      ([entry]) => setFilesBelow(!entry!.isIntersecting && entry!.boundingClientRect.top > el.getBoundingClientRect().top),
      // Its title has to be on screen, not only its edge.
      { root: el, rootMargin: '0px 0px -48px 0px' },
    );
    observer.observe(card);
    return () => observer.disconnect();
  }, [filesToLookAt, lastTurnKey]);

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

            <MyTeams
              teams={teams}
              chosenId={chosenTeamId}
              access={access}
              limit={3}
              onChoose={onChooseTeam}
              onOpenAll={onOpenTeams}
            />

            <div className="preset-grid">
              {PRESETS.map(({ intent, title, text }) => (
                <button
                  key={intent}
                  type="button"
                  className="preset-card"
                  onClick={() => onApplyPreset(intent, defaultAgents)}
                >
                  <span className="preset-card-title">{title}</span>
                  <span className="preset-card-sub">{text}</span>
                </button>
              ))}
            </div>
          </section>
        ) : (
          turns.map((turn) => (
            <ErrorBoundary
              key={turn.key}
              fallback={<BrokenTurn question={turn.promptMessage?.content} />}
              drawn={turn}
            >
              <TurnBlock
                turn={turn}
                pictures={picturesOf.get(turn.promptMessage?.id ?? '')}
                workItems={workItems}
                teamQuestions={teamQuestions}
                changeSets={changesOf.get(turn.run?.id ?? '')}
                changesOnline={changesOnline}
                providers={providers}
                access={access}
                planWait={planWait && planWait.runId === turn.run?.id ? planWait : null}
                briefMd={briefMd}
                escalating={Boolean(turn.run) && escalatingRunId === turn.run?.id}
                escalateAvailable={!hasActiveRun && turn.run?.id === latestRunId}
                busy={hasActiveRun}
                {...actions}
              />
            </ErrorBoundary>
          ))
        )}
      </div>

      {filesBelow ? (
        <button type="button" className="live-updates-pill" onClick={() => scrollToBottom(true)}>
          ↓ {formatCount(filesToLookAt, 'file')} to look at
        </button>
      ) : hasUnseenBelow && (
        <button
          type="button"
          className="live-updates-pill"
          onClick={() => (planWaits && showPlanTop(true) ? setHasUnseenBelow(false) : scrollToBottom(true))}
        >
          ↓ New text
        </button>
      )}
    </main>
  );
});

/** Typing a message changes the page around the conversation, but not the conversation itself. */
export function Feed(props: FeedProps) {
  return (
    <ErrorBoundary fallback={<BrokenConversation />} drawn={props.messages}>
      <FeedView {...useStableCallbacks(props)} />
    </ErrorBoundary>
  );
}
