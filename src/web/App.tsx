import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  MAX_AGENTS_PER_RUN,
  inOrder,
  isBuiltIn,
  type AttachmentInfo,
  type AttachmentInput,
  type CouncilConfig,
  type DecisionOption,
  type LinkedId,
  type MessageRecord,
  type PlanCheck,
  type PlanDecision,
  type ProfileRecord,
  type ProviderHealth,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
  type RunMode,
  type RunRecord,
  type RunRoundRecord,
  type TeamPlan,
  type ThreadRecord,
  type ThreadSSEEvent,
  type ThreadSummary,
  type WorkItemRecord,
} from '../shared/types.js';
import type { AccessLimitPatch, AccessOverview, Citation, ToolActivity } from '../shared/access.js';
import type { ChosenView, LibraryEntry, Wish } from '../shared/library.js';
import { linkedOnes, type LinkedView, type MessageStage } from '../shared/linked.js';
import { describeNotReady, whyNotThere } from '../shared/readiness.js';
import { readExtras } from '../shared/run-extras.js';
import { briefHas } from '../shared/brief.js';
import { ERROR_CODES } from '../shared/errors.js';
import type { GivenFile, MachineNews, MachineStep, ThreadMachine } from '../shared/machines.js';
import { mentionInstead } from '../shared/mentions.js';
import type { SavedTeam, ThreadTeam } from '../shared/saved-teams.js';
import type { SearchHit } from '../shared/search.js';
import type { UsageOverview, UsageWindow } from '../shared/usage.js';
import { agentName, nameAgents } from '../shared/wording.js';
import type { WaitingMessage, WaitsFor } from '../shared/waiting.js';
import type { TeamQuestion } from '../shared/workload.js';
import {
  NEW_CONVERSATION,
  describeAgentAccess,
  findProject,
  readChoices,
  withFolderChange,
  type ConversationChoices,
} from './lib/access.js';
import { choicesOfRun, loadSentFiles, toBoxFile, type BoxChoices, type BoxFile } from './lib/again.js';
import { askAgainText, forDevice, isWaiting, listMisfits } from './lib/changes.js';
import {
  ApiClientError,
  ThreadEventStream,
  api,
  generateIdempotencyKey,
  onAuthLost,
  type AccessEnded,
  type AuthStatusResponse,
  type ConnectionState,
  type StartRunInput,
} from './lib/api.js';
import {
  defaultRelaySteps,
  intentToRunMode,
  isComposerIntent,
  isRunActive,
  listAvailableAgents,
  listByItself,
  listReadyProviders,
  mergeWorkItems,
  noReadyProviders,
  normalizeRunRecord,
  parseRouteDecision,
  parseSynthesisVerdict,
  readRunRouteDecision,
  runModeToIntent,
  selectDefaultAgentsFromHealth,
  showsAgentPicker,
  usableAgents,
  type ComposerIntent,
} from './lib/format.js';
import { machinesApi } from './lib/api-machines.js';
import { workflowsApi, type WorkflowAct } from './lib/api-workflows.js';
import { extrasOf, NO_EXTRAS, type ConversationExtras } from './lib/conversation-extras.js';
import { withPeerNames } from './lib/council.js';
import { decisionProblem, type DecisionProblem } from './lib/decisions.js';
import type { FoundMessage } from './lib/find.js';
import { topSheet } from './lib/hooks.js';
import { saveConversation } from './lib/save-file.js';
import { clearAllDrafts, readDraft, writeDraft } from './lib/drafts.js';
import { readPlanDraft, typedAtPlan } from './lib/plan-draft.js';
import { LiveText } from './lib/live-text.js';
import { goToPath, usePanelHistory } from './lib/panel-history.js';
import { registerWorker, renewPush, turnOnPush } from './lib/push.js';
import { deployedShellIsNewer, isBusy } from './lib/pwa-update.js';
import { isInWorkspace, otherUsed, withoutWorkspace, workspaceBlock } from './lib/machines.js';
import { visibleText } from './lib/readable.js';
import {
  describeAbsent,
  intentOf,
  isChanged,
  patchForTeam,
  sameChoice,
  teamFromSetup,
  type TeamPatch,
  type TeamSetup,
} from './lib/saved-teams.js';
import { useSavedTeams } from './lib/use-saved-teams.js';
import { useTeamsSheet } from './lib/use-teams-sheet.js';
import { useRunNotices } from './lib/use-run-notices.js';
import { useToolCalls } from './lib/use-tool-calls.js';
import { forgetSignOut, signOut, signOutWaits } from './lib/sign-out.js';
import { mergeUsageWindows } from './lib/usage.js';
import { useChanges } from './lib/use-changes.js';
import { isWaitingCall, signsOfCalls, withWaiting } from './lib/tool-calls.js';
import { blockOf } from './lib/connections.js';
import { useConnections } from './lib/use-connections.js';
import {
  calledName,
  companiesAmong,
  hasNoCredit,
  keepNames,
  keepRunNames,
  linkedViews,
  mentionsHere,
  namesToKeep,
  notLinked,
  notesOf,
  sayBefore,
  sayNotLinked,
  sayPlace,
  sayWhereTo,
  whoIsCalled,
  whyNobodyByItself,
  withLinkedView,
  withNote,
  type AnswerNotes,
  type NextQuestion,
  type Obstacle,
} from './lib/linked.js';
import { useLibrary } from './lib/use-library.js';
import { useLibrarySheet } from './lib/use-library-sheet.js';
import { MemoryHere, ShowAi } from './lib/ais-context.js';
import { useAisSheet } from './lib/use-ais-sheet.js';
import { useMemory } from './lib/use-memory.js';
import { useSchedules } from './lib/use-schedules.js';
import { findStopped, mayWorkThere, whyWithout } from './lib/projects.js';
import { choiceOf, projectState, type NewProject } from './lib/use-project.js';
import { useWorkspaces, whatHappened, WorkspaceHere, WorkspaceOfTurns, type WorkspaceHereState } from './lib/use-workspaces.js';
import { agentsAtLimit, intentOf as intentOfMessage } from './lib/waiting.js';
import { countWorking, describeChange, describeWorkElsewhere } from './lib/work.js';
import { withPartEvent, withTeamQuestion } from './lib/team.js';
import { castNow, hasLaterStep } from './lib/workflows.js';
import {
  clearCachedConversations,
  clearOfflineCache,
  consumePendingThreadId,
  listCachedThreadIds,
  loadCachedAiNames,
  loadCachedThreadSnapshot,
  loadCachedThreadsList,
  removeCachedThreadSnapshot,
  saveCachedAiNames,
  saveCachedThreadSnapshot,
  saveCachedThreadsList,
} from './lib/offline-cache.js';
import { useSavedThreads } from './lib/saved-threads.js';
import { AccessChip } from './components/AccessChip.js';
import { AccessSheet } from './components/AccessSheet.js';
import { AgentPickerBar } from './components/AgentPickerBar.js';
import { AskInstead, whyNobodyAsked } from './components/AskInstead.js';
import { BeforeSending } from './components/BeforeSending.js';
import { BriefSheet, MAX_BRIEF_CHARS } from './components/BriefSheet.js';
import { ChangesSheet } from './components/ChangesSheet.js';
import { Composer, type ForWorkspace, type PutBack } from './components/Composer.js';
import { Feed } from './components/Feed.js';
import type { PlanWait } from './components/PlanCard.js';
import { ConversationMenu } from './components/ConversationMenu.js';
import { FullscreenSheet } from './components/FullscreenSheet.js';
import type { FullscreenContent } from './components/MarkdownView.js';
import { ModeSheet } from './components/ModeSheet.js';
import { MyTeams, TeamStatus } from './components/MyTeams.js';
import { NoConnectionView } from './components/NoConnectionView.js';
import { PairingView } from './components/PairingView.js';
import { ProfileSheet } from './components/ProfileSheet.js';
import { SettingsSheet, type SettingsTab, type ThemePref } from './components/SettingsSheet.js';
import { TeamNote } from './components/TeamNote.js';
import { TeamsSheet } from './components/TeamsSheet.js';
import { ThreadDrawer } from './components/ThreadDrawer.js';
import { TopBar } from './components/TopBar.js';
import { WaitingLine } from './components/WaitingLine.js';
import { WithCode } from './components/WithCode.js';
import { WorkSheet } from './components/WorkSheet.js';
import { WorkStepDetails } from './components/WorkStepDetails.js';
import { ConnectionsPane } from './components/connections/ConnectionsPane.js';
import { ConnectionSwitches } from './components/connections/ConnectionSwitches.js';
import { QuestionBar } from './components/connections/QuestionBar.js';
import { ToolCallsHere } from './components/connections/UsedCalls.js';
import { ChosenLine } from './components/library/ChosenLine.js';
import { ProjectOnMac } from './components/machines/ProjectOnMac.js';
import { AisSheet } from './components/ais/AisSheet.js';
import { LibrarySheet } from './components/library/LibrarySheet.js';
import { ScheduleSheet, type EditedSchedule } from './components/schedules/ScheduleSheet.js';
import { TaskLine } from './components/schedules/TaskLine.js';
import { TaskList } from './components/schedules/TaskList.js';
import { WishSheet, type EditedWish } from './components/schedules/WishSheet.js';

const THEME_STORAGE_KEY = 'ai_collab_theme';
const INTENT_PREFIX = 'ai_collab_intent_';

const DEFAULT_COUNCIL_CONFIG: CouncilConfig = {
  maxRounds: 2,
  anonymizePeers: true,
  lens: 'balanced',
  moderator: 'auto',
};

interface ToastItem {
  id: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

function parseThreadIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/t\/([^/?#]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function storedIntentKey(threadId: string | null): string {
  return `${INTENT_PREFIX}${threadId ?? 'new'}`;
}

function hasStoredIntent(threadId: string | null): boolean {
  try {
    return localStorage.getItem(storedIntentKey(threadId)) != null;
  } catch {
    return false;
  }
}

function readStoredIntent(threadId: string | null): ComposerIntent {
  try {
    const saved = localStorage.getItem(storedIntentKey(threadId));
    if (isComposerIntent(saved)) return saved;
  } catch {
    // Ignore storage errors
  }
  return 'auto';
}

function writeStoredIntent(threadId: string | null, intent: ComposerIntent): void {
  try {
    localStorage.setItem(`${INTENT_PREFIX}${threadId ?? 'new'}`, intent);
  } catch {
    // Ignore storage errors
  }
}

function isMessageRecord(value: unknown): value is MessageRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Partial<MessageRecord>;
  return typeof rec.id === 'string' && typeof rec.content === 'string';
}

function readRunPromptMessage(payload: Record<string, unknown>): MessageRecord | undefined {
  const candidate = payload.userMessage ?? payload.promptMessage;
  return isMessageRecord(candidate) ? candidate : undefined;
}

function buildQueuedSteerMessage(
  ev: ThreadSSEEvent,
  messageId: string,
  content: string
): MessageRecord {
  return {
    id: messageId,
    threadId: ev.threadId,
    runId: ev.runId ?? (typeof ev.payload.runId === 'string' ? ev.payload.runId : null),
    roundId: typeof ev.payload.roundId === 'string' ? ev.payload.roundId : null,
    role: 'user',
    kind: 'interjection',
    agentId: null,
    transportMode: null,
    modelId: null,
    stepRoleLabel: null,
    content,
    thinking: '',
    parsedVerdictJson: null,
    status: 'completed',
    errorCode: null,
    errorDetail: null,
    starred: false,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    ttftMs: null,
    latencyMs: null,
    estimatedCostUsd: null,
    citations: [],
    activity: [],
    queuedAt: null,
    gotPlaceAt: null,
    createdAt: ev.createdAt,
    updatedAt: ev.createdAt,
  };
}

/** Adds what an agent just used, or a page it relied on, to its message. */
function addActivity(message: MessageRecord, activity?: ToolActivity, citation?: Citation): MessageRecord {
  const citations = message.citations ?? [];
  return {
    ...message,
    activity: activity ? [...(message.activity ?? []), activity] : message.activity,
    citations:
      citation && !citations.some((c) => c.url === citation.url)
        ? [...citations, citation]
        : citations,
  };
}

/** Several who are called by name work as a team, unless another way for several was chosen. */
const wayOfCalled = ({ length }: readonly ProviderId[], chosen: ComposerIntent): ComposerIntent =>
  length === 1 ? 'single' : chosen === 'auto' || chosen === 'single' ? 'team' : chosen;

/** Nobody is no choice that can be kept. */
const startingAgents = (defaultAgents: ProviderId[]) => (defaultAgents.length > 0 ? { defaultAgents } : {});

/** The Mac needs a moment to wake up. Until then, what is saved on this device is better than nothing. */
const SHOW_SAVED_AFTER_MS = 2_000;
/** How often to look for news when no conversation reports it. */
const LOOK_AGAIN_MS = 15_000;
const NO_PROFILES: ProfileRecord[] = [];

interface SentMessage {
  threadId: string;
  prompt: string;
  /** Tells whether the next message is the same one, tried again. */
  signature: string;
  key: string;
  /** The answer began, whatever became of the reply to the request. */
  started: boolean;
}

/** What can be changed in a conversation and is kept on the Mac. */
type ChoicePatch = Partial<ConversationChoices> &
  Partial<Omit<TeamPatch, 'team'>> & { team?: ThreadTeam | null };

export function App() {
  // Auth state
  const [authLoading, setAuthLoading] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [pairingInProgress, setPairingInProgress] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [authAccessError, setAuthAccessError] = useState<ApiClientError | null>(null);

  // Navigation & Theme
  const [activeThreadId, setActiveThreadId] = useState<string | null>(() =>
    parseThreadIdFromPath(window.location.pathname)
  );
  const [themePref, setThemePref] = useState<ThemePref>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // Ignore
    }
    return 'system';
  });

  // Core Data
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeThread, setActiveThread] = useState<ThreadRecord | null>(null);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [rounds, setRounds] = useState<RunRoundRecord[]>([]);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [workItems, setWorkItems] = useState<WorkItemRecord[]>([]);
  const [pictures, setPictures] = useState<AttachmentInfo[]>([]);
  const [teamQuestions, setTeamQuestions] = useState<TeamQuestion[]>([]);
  const [latestSeq, setLatestSeq] = useState(0);
  const [escalatingRunId, setEscalatingRunId] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderHealth[]>([]);
  /** What linked AIs do before the first word of an answer. */
  const [answerNotes, setAnswerNotes] = useState<AnswerNotes>({});
  /** The Mac asks before it gives a message to a company that the screen did not name. */
  const [askFirst, setAskFirst] = useState<{
    threadId: string;
    way: NextQuestion['intent'];
    words: string;
    companies: LinkedId[];
  } | null>(null);
  const yesToRef = useRef<LinkedId[]>([]);
  /** Counts up to send what is in the message box. */
  const [sendCount, setSendCount] = useState(0);
  /** Null until the Mac has said them. */
  const [knownProfiles, setProfiles] = useState<ProfileRecord[] | null>(null);
  const profiles = knownProfiles ?? NO_PROFILES;
  const [servingOfflineCache, setServingOfflineCache] = useState(false);
  const [threadLoad, setThreadLoad] = useState<'loading' | 'ready' | 'failed'>('ready');
  const [access, setAccess] = useState<AccessOverview | null>(null);
  const [accessFailed, setAccessFailed] = useState(false);
  const [usage, setUsage] = useState<UsageOverview | null>(null);
  const [planWait, setPlanWait] = useState<PlanWait | null>(null);
  const [waiting, setWaiting] = useState<WaitingMessage | null>(null);
  const waitingAskRef = useRef(0);
  /** The workspace of a conversation that does not exist yet. */
  const [newMachine, setNewMachine] = useState<(ThreadMachine & { project?: NewProject }) | null>(null);
  /** Files that are on the Mac already, so that a message tried again does not send them twice. */
  const givenRef = useRef(new WeakMap<File, { threadId: string; file: GivenFile }>());
  const [extras, setExtras] = useState<ConversationExtras>(NO_EXTRAS);
  const extrasAskRef = useRef(0);
  /** Counts up to load the open conversation again and to follow it from there. */
  const [reloadCount, setReloadCount] = useState(0);
  const reloadThread = useCallback(() => setReloadCount((n) => n + 1), []);

  // Composer & Controls
  const [selectedAgents, setSelectedAgents] = useState<ProviderId[]>(() =>
    selectDefaultAgentsFromHealth([])
  );
  const [intent, setIntent] = useState<ComposerIntent>(() => readStoredIntent(activeThreadId));
  const [quality, setQuality] = useState<QualityTier>('fast');
  const [councilConfig, setCouncilConfig] = useState<CouncilConfig>(DEFAULT_COUNCIL_CONFIG);
  /** Empty until the owner changes the steps; until then they follow the agents that are ready. */
  const [customRelay, setCustomRelay] = useState<RelayStepConfig[]>([]);
  const relayConfig = useMemo(
    () =>
      customRelay.length > 0
        ? customRelay
        : defaultRelaySteps(selectDefaultAgentsFromHealth(providers)),
    [customRelay, providers]
  );
  /** Deleted elsewhere while it was open here. It can still be read, and what is sent starts a new one. */
  const [goneThreadId, setGoneThreadId] = useState<string | null>(null);
  const gone = goneThreadId !== null && goneThreadId === activeThreadId;
  /** Whose text is in the message box. Null for the next new conversation. */
  const draftThreadId = gone ? null : activeThreadId;
  /** For a conversation that does not exist yet. Every new one starts with chat only. */
  const [newChoices, setNewChoices] = useState<ConversationChoices>({ ...NEW_CONVERSATION });
  const [newTeam, setNewTeam] = useState<ThreadTeam | null>(null);
  const [draft, setDraft] = useState<string>(() => readDraft(activeThreadId));
  const [putBack, setPutBack] = useState<PutBack | null>(null);
  const [sending, setSending] = useState(false);
  const [createdThreadId, setCreatedThreadId] = useState<string | null>(null);
  /** Counts up to put the cursor into the message box. */
  const [focusCount, setFocusCount] = useState(0);

  // Connection & UI Sheets
  const [connectionState, setConnectionState] = useState<ConnectionState>('connected');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [found, setFound] = useState<FoundMessage | null>(null);
  const savedThreads = useSavedThreads(
    threads.length > 0 && (connectionState === 'offline' || connectionState === 'unreachable'),
    drawerOpen
  );
  const [modeSheetOpen, setModeSheetOpen] = useState(false);
  const [accessSheetOpen, setAccessSheetOpen] = useState(false);
  const teamsSheet = useTeamsSheet(activeThreadId);
  const librarySheet = useLibrarySheet();
  const aisSheet = useAisSheet();
  const [editedSchedule, setEditedSchedule] = useState<EditedSchedule | null>(null);
  const [editedWish, setEditedWish] = useState<EditedWish | null>(null);
  const [briefSheetOpen, setBriefSheetOpen] = useState(false);
  const [briefSaving, setBriefSaving] = useState(false);
  const [previousBrief, setPreviousBrief] = useState<{ threadId: string; briefMd: string } | null>(
    null
  );
  const [profileSheetOpen, setProfileSheetOpen] = useState(false);
  const [newNotesAbout, setNewNotesAbout] = useState<ProfileRecord['kind']>('project');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workOpen, setWorkOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [fullscreenItem, setFullscreenItem] = useState<FullscreenContent | null>(null);
  /** The set of changes that is open, and in it the file. Without one the list is shown. */
  const [changesOpen, setChangesOpen] = useState<{ setId: string; path: string | null } | null>(null);
  const closeChanges = useCallback(() => setChangesOpen(null), []);
  const openChangedFile = useCallback(
    (path: string | null) => setChangesOpen((prev) => prev && { ...prev, path }),
    []
  );
  // Above everything else that follows the history, so that the address is right by then.
  usePanelHistory({
    drawer: { open: drawerOpen, close: closeDrawer },
    menu: { open: menuOpen, close: () => setMenuOpen(false) },
    mode: { open: modeSheetOpen, close: () => setModeSheetOpen(false) },
    access: { open: accessSheetOpen, close: () => setAccessSheetOpen(false) },
    ...teamsSheet.panels,
    ...librarySheet.panels,
    ...aisSheet.panels,
    schedule: { open: editedSchedule !== null, close: () => setEditedSchedule(null) },
    wish: { open: editedWish !== null, close: () => setEditedWish(null) },
    brief: { open: briefSheetOpen, close: () => setBriefSheetOpen(false) },
    profiles: { open: profileSheetOpen, close: () => setProfileSheetOpen(false) },
    settings: { open: settingsOpen, close: () => setSettingsOpen(false) },
    work: { open: workOpen, close: () => setWorkOpen(false) },
    details: { open: fullscreenItem !== null, close: () => setFullscreenItem(null) },
    changes: { open: changesOpen !== null, close: closeChanges },
    changedFile: { open: Boolean(changesOpen?.path), close: () => openChangedFile(null) },
  });
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [waitingSw, setWaitingSw] = useState<ServiceWorker | null>(null);
  const [shellUpdateAvailable, setShellUpdateAvailable] = useState(false);

  const pendingDeleteTimers = useRef<Map<string, number>>(new Map());
  /** Deleted here. A list that is on its way, or saved on this device, may still have them. */
  const deletedIdsRef = useRef<Set<string>>(new Set());
  const activeThreadIdRef = useRef(activeThreadId);
  const draftThreadIdRef = useRef(draftThreadId);
  const agentSelectionLockedRef = useRef(false);
  const healthDefaultsAppliedRef = useRef(false);
  const escalateLockRef = useRef(false);
  const atWorkRef = useRef(false);
  const latestSeqRef = useRef(0);
  /** The conversation whose content is on screen, which can lag behind the address. */
  const shownThreadIdRef = useRef<string | null>(null);
  /** True while the content on screen came from this device instead of the Mac. */
  const staleSnapshotRef = useRef(false);
  const readUpToRef = useRef<{ threadId: string; seq: number } | null>(null);
  const swRegistrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const shellReloadLockRef = useRef(false);
  /** The owner asked for the new version, so nothing holds it back. */
  const updateWantedRef = useRef(false);
  const justPairedRef = useRef(false);
  const sentRef = useRef<SentMessage | null>(null);
  const sendingRef = useRef(false);
  /** Automatic reloads in a row, so that they become rarer while the Mac has trouble. */
  const reloadsRef = useRef(0);
  const openedThreadIdRef = useRef<string | null>(null);
  const readOnlyRef = useRef(false);
  /** Resolves to false when the latest change to a conversation's choices could not be saved. */
  const savingChoicesRef = useRef<Promise<boolean> | null>(null);
  /** A team chosen while the Mac could not be reached. It is told before anything else. */
  const untoldTeamRef = useRef<{ threadId: string; patch: ChoicePatch } | null>(null);
  const teamNowRef = useRef<ThreadTeam | null>(null);
  const providersRef = useRef<ProviderHealth[]>([]);
  providersRef.current = providers;
  activeThreadIdRef.current = activeThreadId;
  draftThreadIdRef.current = draftThreadId;
  latestSeqRef.current = latestSeq;
  sendingRef.current = sending;
  const canUseLiveSession = Boolean(authStatus?.authenticated);
  const canViewApp = Boolean(authStatus?.authenticated || authStatus?.offlineCache);
  /** Reading what is saved here, without a Mac that could take or stop anything. */
  const readOnly = Boolean(authStatus?.offlineCache && !authStatus.authenticated);
  readOnlyRef.current = readOnly;
  const mode = intentToRunMode(intent);

  // The sheet on top covers everything outside it, so messages are shown inside it meanwhile.
  const [toastHost, setToastHost] = useState<Element | null>(null);
  useEffect(() => {
    setToastHost(topSheet());
  });

  const pushToast = useCallback(
    (
      message: string,
      opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, message, actionLabel: opts?.actionLabel, onAction: opts?.onAction }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, opts?.durationMs ?? 3500);
    },
    []
  );

  const changes = useChanges(activeThreadId, pushToast);
  const services = useConnections({
    live: canUseLiveSession,
    allowed: canViewApp,
    shown: librarySheet.open || accessSheetOpen || aisSheet.open || editedSchedule !== null,
    threadId: draftThreadId,
    idsOn: activeThread && activeThread.id === draftThreadId ? activeThread.connections : undefined,
    hasQuestion: Boolean(threads.find(({ id }) => id === activeThreadId)?.waitingCalls),
  });
  const servicesOn = services?.on ?? [];
  const toolCalls = useToolCalls(activeThreadId, {
    live: canUseLiveSession,
    signs: useMemo(() => signsOfCalls(runs, messages), [runs, messages]),
    credentialId: services?.overview?.yesKey?.credentialId ?? null,
  });
  const { reloadSoon: reloadCallsSoon } = toolCalls;
  const memory = useMemory({
    live: canUseLiveSession,
    online: connectionState === 'connected' || connectionState === 'reconnecting',
    allowed: canViewApp,
    shown: aisSheet.open,
    onToast: pushToast,
  });
  const { reloadSoon: reloadMemorySoon } = memory;
  const workspaces = useWorkspaces({ live: canUseLiveSession, allowed: canViewApp, shown: aisSheet.open || accessSheetOpen });
  const { setHere: showWorkspace, onNews: onWorkspaceNews, onStep: onWorkspaceStep, onGiven: onFilesGiven } = workspaces;
  const { notices, tell: showNotice } = useRunNotices(activeThreadId, toolCalls.calls.some(isWaitingCall));
  const { show: showChanges, reload: reloadChanges, reloadSoon: reloadChangesSoon } = changes;

  // Sync URL with History API
  const navigateToThread = useCallback((threadId: string | null, replace = false) => {
    setActiveThreadId(threadId);
    setFound(null);
    goToPath(threadId ? `/t/${encodeURIComponent(threadId)}` : '/', replace);
  }, []);

  // Theme application
  useEffect(() => {
    const root = document.documentElement;
    if (themePref === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', themePref);
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themePref);
    } catch {
      // Ignore
    }
  }, [themePref]);

  // visualViewport keyboard clearance handler (sets --app-height CSS custom property)
  useEffect(() => {
    const updateViewportHeight = () => {
      const vv = window.visualViewport;
      const height = vv ? vv.height : window.innerHeight;
      const offsetTop = vv ? vv.offsetTop : 0;
      document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
      document.documentElement.style.setProperty('--app-offset-top', `${Math.round(offsetTop)}px`);
    };

    updateViewportHeight();
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('resize', updateViewportHeight);
      vv.addEventListener('scroll', updateViewportHeight);
    }
    window.addEventListener('resize', updateViewportHeight);

    return () => {
      if (vv) {
        vv.removeEventListener('resize', updateViewportHeight);
        vv.removeEventListener('scroll', updateViewportHeight);
      }
      window.removeEventListener('resize', updateViewportHeight);
    };
  }, []);

  // Service Worker registration + deferred update flow + push click message listener
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    const hadController = Boolean(navigator.serviceWorker.controller);

    const handleSwMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; threadId?: string } | null;
      if (data?.type === 'NAVIGATE_THREAD' && data.threadId) {
        navigateToThread(data.threadId);
      }
    };
    navigator.serviceWorker.addEventListener('message', handleSwMessage);

    let refreshing = false;
    const handleControllerChange = () => {
      if (!hadController || refreshing) return;
      if (!updateWantedRef.current && (atWorkRef.current || isBusy(sendingRef.current))) {
        setShellUpdateAvailable(true);
        return;
      }
      refreshing = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);

    const applyIdleUpdate = (waiting: ServiceWorker | null, shellNewer: boolean) => {
      // A reload would throw away pictures and half-written text, so then the owner decides.
      if (atWorkRef.current || isBusy(sendingRef.current)) {
        if (waiting) setWaitingSw(waiting);
        if (shellNewer) setShellUpdateAvailable(true);
        return;
      }
      if (waiting) {
        waiting.postMessage({ type: 'SKIP_WAITING' });
        return;
      }
      if (shellNewer && !shellReloadLockRef.current) {
        shellReloadLockRef.current = true;
        window.location.reload();
      }
    };

    const checkForAppUpdate = async () => {
      const reg = swRegistrationRef.current;
      if (reg) {
        try {
          await reg.update();
        } catch {
          // Ignore update check failures while offline
        }
        if (reg.waiting) setWaitingSw(reg.waiting);
      }
      const shellNewer = import.meta.env.PROD ? await deployedShellIsNewer() : false;
      if (shellNewer) setShellUpdateAvailable(true);
      applyIdleUpdate(reg?.waiting ?? null, shellNewer);
    };

    const onForeground = () => {
      if (document.visibilityState === 'visible') {
        void checkForAppUpdate();
      }
    };

    if (import.meta.env.PROD) {
      void registerWorker()
        .then((reg) => {
          swRegistrationRef.current = reg;
          if (reg.waiting) {
            setWaitingSw(reg.waiting);
          }
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                setWaitingSw(installing);
                applyIdleUpdate(installing, false);
              }
            });
          });
          void checkForAppUpdate();
        })
        .catch(() => {
          // Ignore SW registration failure on non-HTTPS dev origins
        });
    }

    document.addEventListener('visibilitychange', onForeground);
    window.addEventListener('pageshow', onForeground);

    return () => {
      navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
      document.removeEventListener('visibilitychange', onForeground);
      window.removeEventListener('pageshow', onForeground);
    };
  }, [navigateToThread]);

  // Browser back/forward + manifest shortcut preset parsing + iOS cold-start push deep-link
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const preset = params.get('preset');
    if (preset === 'council') {
      setIntent('council');
      writeStoredIntent(activeThreadId, 'council');
    } else if (preset === 'all3') {
      setIntent('parallel');
      writeStoredIntent(activeThreadId, 'parallel');
    }

    // Check iOS cold-start IndexedDB pendingThreadId
    void consumePendingThreadId().then((pendingId) => {
      if (pendingId) {
        navigateToThread(pendingId, true);
      }
    });

    const onPopState = () => {
      const threadId = parseThreadIdFromPath(window.location.pathname);
      // Closing a panel goes back as well, and stays in the same conversation.
      setFound((current) => (current?.threadId === threadId ? current : null));
      setActiveThreadId(threadId);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [navigateToThread]);

  // Sync draft when switching threads
  useEffect(() => {
    const saved = readDraft(activeThreadId);
    const onItsWay =
      sendingRef.current &&
      sentRef.current?.threadId === activeThreadId &&
      sentRef.current?.prompt === saved.trim();
    setDraft(onItsWay ? '' : saved);
    const params = new URLSearchParams(window.location.search);
    const preset = params.get('preset');
    if (preset === 'council') {
      setIntent('council');
      return;
    }
    if (preset === 'all3') {
      setIntent('parallel');
      return;
    }
    setIntent(readStoredIntent(activeThreadId));
  }, [activeThreadId]);

  const handleDraftChange = useCallback(
    (value: string) => {
      setDraft(value);
      writeDraft(draftThreadId, value);
    },
    [draftThreadId]
  );

  // Initial Auth + QR Fragment Exchange
  const checkAuthAndBootstrap = useCallback(async (quiet = false) => {
    if (!quiet) setAuthLoading(true);
    setAuthAccessError(null);
    let answered = false;
    const showSaved = async (state: ConnectionState): Promise<boolean> => {
      if (signOutWaits()) return false;
      const cached = await loadCachedThreadsList();
      if (!cached || cached.length === 0) return false;
      // The Mac may have answered while the copy was being read.
      if (answered) return true;
      setThreads(cached);
      setServingOfflineCache(true);
      setAuthStatus({ authenticated: false, offlineCache: true });
      setConnectionState(state);
      setAuthLoading(false);
      return true;
    };
    /** This device may no longer read the conversations, so the copies on it go as well. */
    const shutOut = async (accessEnded: AccessEnded = null) => {
      setThreads([]);
      setServingOfflineCache(false);
      setAuthStatus({ authenticated: false, offlineCache: false, accessEnded });
      // Whoever has a device that was removed should find nothing. After its time was up it is most
      // likely still the owner's, who wants to go on with what they had not sent.
      if (accessEnded === 'revoked') {
        clearAllDrafts();
        setDraft('');
      }
      await clearCachedConversations();
    };
    const early = window.setTimeout(() => {
      if (!quiet) void showSaved('reconnecting');
    }, SHOW_SAVED_AFTER_MS);
    try {
      // Before anything is shown, and before the device is connected once more.
      if (signOutWaits()) {
        // The app may have been closed while it was still waiting for the Mac.
        clearAllDrafts();
        setDraft('');
        await clearCachedConversations();
        await signOut();
      }

      // Check #token=... QR pairing fragment and strip immediately from URL/history
      const hash = window.location.hash;
      const tokenMatch = hash.match(/token=([^&]+)/);
      if (tokenMatch?.[1]) {
        const token = decodeURIComponent(tokenMatch[1]);
        window.history.replaceState(
          null,
          '',
          window.location.pathname + window.location.search
        );
        setPairingInProgress(true);
        try {
          await api.pairWithToken(token);
          justPairedRef.current = true;
        } catch (err) {
          setPairingError(
            err instanceof Error ? err.message : 'This code is no longer valid. Make a new one on your Mac.'
          );
        } finally {
          setPairingInProgress(false);
        }
      }

      const status = await api.getAuthStatus();
      // Signed out here while the Mac was being asked.
      if (signOutWaits()) return;
      answered = true;
      if (status.authenticated) setAuthStatus({ ...status, offlineCache: false });
      else await shutOut(status.accessEnded);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 403) {
        answered = true;
        await shutOut();
        // A code was refused for the same reason. It would still stand there when this is put right.
        setPairingError(null);
        setAuthAccessError(err);
        return;
      }

      // If offline, allow cached read-only view if cached threads exist
      const state = navigator.onLine ? 'unreachable' : 'offline';
      if (!(await showSaved(state))) {
        setAuthStatus({ authenticated: false, offlineCache: false, noAnswer: true });
        setConnectionState(state);
      }
    } finally {
      window.clearTimeout(early);
      setAuthLoading(false);
    }
  }, []);

  useEffect(() => {
    void checkAuthAndBootstrap();
    // Signed out on the Mac, or the time of this device was up.
    return onAuthLost(() => void checkAuthAndBootstrap(true));
  }, [checkAuthAndBootstrap]);

  useEffect(() => {
    if (!canUseLiveSession || !import.meta.env.PROD) return;
    const justPaired = justPairedRef.current;
    justPairedRef.current = false;
    const turnOn = () =>
      void turnOnPush()
        .then((problem) => pushToast(problem ?? 'Notifications are on'))
        .catch(() => pushToast('Could not turn them on. Try again in Settings.'));
    void renewPush()
      .then((result) => {
        if (result !== 'lost' || !justPaired) return;
        pushToast('Notifications are off on this device.', {
          durationMs: 12_000,
          actionLabel: 'Turn on',
          onAction: turnOn,
        });
      })
      .catch(() => {
        // The next start tries again
      });
  }, [canUseLiveSession, pushToast]);

  /** Conversations with a copy on this device that the list leaves out because they are archived. */
  const archivedCopiesRef = useRef(new Set<string>());
  /** What was deleted while this device was not looking does not stay on it either. */
  const removeDeletedCopies = useCallback(async (list: ThreadSummary[]) => {
    const known = new Set([...list.map((t) => t.id), ...archivedCopiesRef.current]);
    const missing = ((await listCachedThreadIds()) ?? []).filter((id) => !known.has(id));
    if (missing.length === 0) return;
    // Asked again, because one of them may have begun after the list was made.
    const [now, archived] = await Promise.all([api.listThreads(), api.listThreads('archived')]);
    for (const { id } of archived) archivedCopiesRef.current.add(id);
    const there = new Set([...now, ...archived].map((t) => t.id));
    for (const id of missing) if (!there.has(id)) await removeCachedThreadSnapshot(id);
  }, []);

  // Refresh threads, providers, profiles
  const refreshCountRef = useRef(0);
  const refreshThreads = useCallback(async () => {
    refreshCountRef.current += 1;
    const count = refreshCountRef.current;
    try {
      const list = await api.listThreads();
      // An answer from before the connection was lost says nothing about now
      if (count !== refreshCountRef.current) return;
      setThreads(list.filter((t) => !deletedIdsRef.current.has(t.id)));
      setServingOfflineCache(staleSnapshotRef.current);
      if (!activeThreadIdRef.current) setConnectionState('connected');
      void saveCachedThreadsList(list);
      void removeDeletedCopies(list).catch(() => {
        // The next list tries again
      });

      // The app icon counts the unread conversations, as notifications do, without the one being read
      const readingId = document.visibilityState === 'visible' ? activeThreadIdRef.current : null;
      const totalUnread = list.filter((t) => t.id !== readingId && t.unreadCount > 0).length;
      if (typeof navigator !== 'undefined' && 'setAppBadge' in navigator) {
        const nav = navigator as Navigator & {
          setAppBadge?: (n?: number) => Promise<void>;
          clearAppBadge?: () => Promise<void>;
        };
        if (totalUnread > 0) {
          void nav.setAppBadge?.(totalUnread).catch(() => {});
        } else {
          void nav.clearAppBadge?.().catch(() => {});
        }
      }
    } catch (err) {
      if (count !== refreshCountRef.current) return;
      // In a conversation the event stream reports the connection.
      const noAnswer = !(err instanceof ApiClientError) || err.status === 0;
      if (noAnswer && !activeThreadIdRef.current) {
        setConnectionState(navigator.onLine ? 'unreachable' : 'offline');
      }
      const cached = await loadCachedThreadsList();
      if (cached) {
        setThreads(cached.filter((t) => !deletedIdsRef.current.has(t.id)));
        setServingOfflineCache(true);
      }
    }
  }, [removeDeletedCopies]);

  /** Resolves to whether the Mac answered. */
  const refreshHealth = useCallback(async (): Promise<boolean> => {
    try {
      const list = await api.getProvidersHealth();
      setProviders(list);
      const names = namesToKeep(list);
      if (names.length > 0) void saveCachedAiNames(names);
      if (
        !healthDefaultsAppliedRef.current &&
        !agentSelectionLockedRef.current &&
        !activeThreadIdRef.current
      ) {
        healthDefaultsAppliedRef.current = true;
        setSelectedAgents(selectDefaultAgentsFromHealth(list));
      }
      return true;
    } catch {
      // Keep last known health
      return false;
    }
  }, []);

  /** The button "Check again". An account that was topped up and a computer that was switched on count at once. */
  const handleCheckAgain = useCallback(async (): Promise<boolean> => {
    const mayBeBack = providers.filter((one) => hasNoCredit(one) || one.linked?.state === 'away');
    await Promise.allSettled(mayBeBack.map(({ provider }) => api.resetProvider(provider)));
    const hasAnswered = await refreshHealth();
    // Nobody waits for the next look around to be told that the Mac is not there.
    if (!hasAnswered) void refreshThreads();
    return hasAnswered;
  }, [providers, refreshHealth, refreshThreads]);

  const refreshAccess = useCallback(async () => {
    try {
      setAccess(await api.getAccess());
      setAccessFailed(false);
    } catch {
      // Keep the last known settings
      setAccessFailed(true);
    }
  }, []);

  const handleChangeAccessLimit = useCallback(
    async (provider: ProviderId, patch: AccessLimitPatch) => {
      try {
        setAccess(await api.setAccessLimit(provider, patch));
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Could not save that. Nothing was changed.');
      }
    },
    [pushToast]
  );

  const refreshUsage = useCallback(async () => {
    try {
      setUsage(await api.getUsage());
    } catch {
      // Without figures the rest of the app works the same
    }
  }, []);

  const handleRefreshUsage = useCallback(async () => {
    try {
      setUsage(await api.getUsage(true));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not get the latest figures.');
    }
  }, [pushToast]);

  const handleReconnectProvider = useCallback(
    async (provider: ProviderId) => {
      const name = agentName(provider);
      try {
        const health = await api.resetProvider(provider);
        setProviders((prev) => prev.map((h) => (h.provider === provider ? health : h)));
        const reason = health.linked && whyNotThere(health);
        pushToast(
          reason
            ? `${describeNotReady({ agent: provider, ...reason })}.`
            : health.linked
              ? `${name} is back on.`
              : health.ready
                ? `${name} is back on. Your next message will check the login.`
                : `${name} is still not ready. Run npm run doctor on your Mac.`
        );
      } catch (err) {
        pushToast(err instanceof Error ? err.message : `Could not reconnect ${name}`);
      }
    },
    [pushToast]
  );

  const handleSwitchLinked = useCallback(
    async (id: LinkedId, isOn: boolean) => {
      try {
        const view = await api.setLinkedOn(id, isOn);
        setProviders((prev) => withLinkedView(prev, view));
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Could not save that. Nothing was changed.', { durationMs: 6000 });
        // It may have been removed on the Mac meanwhile.
        if (err instanceof ApiClientError && err.status !== 0) void refreshHealth();
      }
    },
    [pushToast, refreshHealth]
  );

  const refreshProfiles = useCallback(async () => {
    try {
      const list = await api.listProfiles();
      setProfiles(list);
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    if (!canUseLiveSession) return;
    void refreshThreads();
    void refreshHealth();
    void refreshProfiles();
    void refreshAccess();
    void refreshUsage();
  }, [
    canUseLiveSession,
    refreshThreads,
    refreshHealth,
    refreshProfiles,
    refreshAccess,
    refreshUsage,
  ]);

  // Folders are added on the Mac, so look again whenever the choices are about to be shown.
  useEffect(() => {
    if (!canUseLiveSession || !(accessSheetOpen || aisSheet.open || editedSchedule)) return;
    void refreshAccess();
  }, [canUseLiveSession, accessSheetOpen, aisSheet.open, editedSchedule, refreshAccess]);

  // It says what to allow on the Mac first, and whoever comes back from there finds it as it is now.
  useEffect(() => {
    if (!canUseLiveSession || !accessSheetOpen) return;
    const look = () => {
      if (document.visibilityState === 'visible') void refreshAccess();
    };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [canUseLiveSession, accessSheetOpen, refreshAccess]);

  // So are other AIs, while this page may stand open beside it.
  const showsAgents = modeSheetOpen || teamsSheet.open || aisSheet.open || editedSchedule !== null;
  useEffect(() => {
    if (canUseLiveSession && showsAgents) void refreshHealth();
  }, [canUseLiveSession, showsAgents, refreshHealth]);

  useEffect(() => {
    if (canUseLiveSession && (workOpen || aisSheet.open)) void refreshUsage();
  }, [canUseLiveSession, workOpen, aisSheet.open, refreshUsage]);

  // And all of it can be changed on another device, while it stands open here.
  const showsKnown = aisSheet.open || profileSheetOpen;
  useEffect(() => {
    if (!canUseLiveSession || !showsKnown) return;
    void refreshProfiles();
    const look = () => {
      if (document.visibilityState !== 'visible') return;
      void refreshProfiles();
      void refreshAccess();
      void refreshUsage();
    };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [canUseLiveSession, showsKnown, refreshProfiles, refreshAccess, refreshUsage]);

  /** Shows the way of working that a conversation is stored with. */
  const showSetup = useCallback((thread: ThreadRecord) => {
    agentSelectionLockedRef.current = true;
    const { team, defaultAgents } = thread;
    setSelectedAgents(
      defaultAgents.length > 0 ? defaultAgents : selectDefaultAgentsFromHealth(providersRef.current)
    );
    setQuality(thread.defaultQuality);
    // With a team the Mac knows the way of working, whatever was chosen on this device before.
    if (team || !hasStoredIntent(thread.id)) {
      const hydrated = team
        ? intentOf(thread.defaultMode, defaultAgents)
        : runModeToIntent(thread.defaultMode);
      if (team || hydrated === 'team' || hydrated === 'council' || hydrated === 'relay') {
        setIntent(hydrated);
        writeStoredIntent(thread.id, hydrated);
      }
    }
    setCouncilConfig(thread.councilConfig);
    setCustomRelay(thread.relayConfig);
  }, []);

  /** Resolves to false when the Mac refused the team that was chosen without it. */
  const tellTeam = useCallback(
    async (threadId: string): Promise<boolean> => {
      const untold = untoldTeamRef.current;
      if (untold?.threadId !== threadId) return true;
      const told = () => {
        if (untoldTeamRef.current === untold) untoldTeamRef.current = null;
      };
      try {
        await api.updateThread(threadId, untold.patch);
        told();
        return true;
      } catch (err) {
        const status = err instanceof ApiClientError ? err.status : null;
        if (status === 0) throw err;
        told();
        // Deleted meanwhile, which is said where it is noticed.
        if (status === 404) throw err;
        pushToast('This team could not be used here. Choose it again.');
        return false;
      }
    },
    [pushToast]
  );

  /** False when nothing was typed there. */
  const moveTextToNew = useCallback((threadId: string): boolean => {
    const typed = readDraft(threadId);
    if (!typed.trim()) return false;
    const waiting = readDraft(null);
    // Another window of this device may have moved it a moment ago.
    if (!waiting.endsWith(typed)) writeDraft(null, waiting.trim() ? `${waiting}\n\n${typed}` : typed);
    writeDraft(threadId, '');
    if (draftThreadIdRef.current === null) setDraft(readDraft(null));
    return true;
  }, []);

  const handleThreadGone = useCallback(
    (threadId: string) => {
      void removeCachedThreadSnapshot(threadId);
      void refreshThreads();
      if (shownThreadIdRef.current === threadId) {
        staleSnapshotRef.current = false;
        setServingOfflineCache(false);
        setConnectionState('connected');
        setPlanWait(null);
        setRuns((prev) =>
          prev.map((r) => (isRunActive(r.status) ? { ...r, status: 'aborted' } : r))
        );
        setMessages((prev) =>
          prev.map((m) => (m.status === 'streaming' ? { ...m, status: 'aborted' } : m))
        );
        setGoneThreadId(threadId);
        // From here on the box is the one of the next conversation, so its text outlives this page.
        moveTextToNew(threadId);
        setDraft(readDraft(null));
        return;
      }
      if (activeThreadIdRef.current === threadId) navigateToThread(null, true);
      pushToast(
        moveTextToNew(threadId)
          ? 'This conversation was deleted. What you typed there waits in a new one.'
          : 'This conversation was deleted.',
        { durationMs: 6000 }
      );
    },
    [moveTextToNew, navigateToThread, pushToast, refreshThreads]
  );

  // Load active thread snapshot. Resolves to null when there is nothing to follow.
  const loadThreadSnapshot = useCallback(
    async (threadId: string, stillWanted: () => boolean): Promise<number | null> => {
      let answered = false;
      const showSaved = async (): Promise<boolean> => {
        const cached = await loadCachedThreadSnapshot(threadId);
        const names = await loadCachedAiNames();
        if (answered || !stillWanted() || !cached) return false;
        keepNames(names);
        keepRunNames(cached.runs);
        staleSnapshotRef.current = true;
        shownThreadIdRef.current = threadId;
        latestSeqRef.current = cached.latestSeq;
        setPlanWait(null);
        setWaiting(null);
        setAnswerNotes({});
        setThreadLoad('ready');
        const untold = untoldTeamRef.current;
        const thread =
          untold?.threadId === threadId ? { ...cached.thread, ...untold.patch } : cached.thread;
        if (thread.team) showSetup(thread);
        setActiveThread(thread);
        setRuns(cached.runs.map(normalizeRunRecord));
        setRounds(cached.rounds);
        setMessages(cached.messages);
        setPictures(cached.attachments ?? []);
        setWorkItems(cached.workItems ?? []);
        setTeamQuestions(cached.teamQuestions ?? []);
        showChanges(cached.changeSets ?? []);
        setExtras(extrasOf(cached.extras));
        setLatestSeq(cached.latestSeq);
        setServingOfflineCache(true);
        return true;
      };
      const early = window.setTimeout(
        () => {
          if (shownThreadIdRef.current !== threadId) void showSaved();
        },
        readOnlyRef.current ? 0 : SHOW_SAVED_AFTER_MS
      );
      try {
        await tellTeam(threadId);
        const data = await api.getThread(threadId);
        answered = true;
        // The owner may have moved on to another conversation meanwhile.
        if (!stillWanted()) return data.latestSeq;
        shownThreadIdRef.current = threadId;
        staleSnapshotRef.current = false;
        setThreadLoad('ready');
        keepRunNames(data.runs ?? []);
        setAnswerNotes(notesOf(data.stages));
        setActiveThread(data.thread);
        setRuns((data.runs ?? []).map(normalizeRunRecord));
        setRounds(data.rounds ?? []);
        setMessages(data.messages ?? []);
        setPictures(data.attachments ?? []);
        setWorkItems(Array.isArray(data.workItems) ? data.workItems : []);
        setTeamQuestions(data.teamQuestions ?? []);
        showChanges(data.changeSets ?? []);
        setExtras(extrasOf(data));
        setLatestSeq(data.latestSeq);
        showSetup(data.thread);
        setPlanWait(data.planWaiting ?? null);
        setWaiting(data.waiting ?? null);
        showWorkspace(threadId, data);
        setServingOfflineCache(false);

        readUpToRef.current = { threadId, seq: data.latestSeq };
        if (data.latestSeq > data.thread.lastReadSeq) {
          void api.markThreadRead(threadId, data.latestSeq).catch(() => {});
          setThreads((prev) =>
            prev.map((t) =>
              t.id === threadId ? { ...t, unreadCount: 0, lastReadSeq: data.latestSeq } : t
            )
          );
        }
        return data.latestSeq;
      } catch (err) {
        if (!stillWanted()) return 0;
        if (err instanceof ApiClientError && err.status === 404) {
          answered = true;
          handleThreadGone(threadId);
          return null;
        }
        // Whatever is on screen by now is newer than the copy on this device.
        if (shownThreadIdRef.current === threadId) return latestSeqRef.current;
        if (await showSaved()) return latestSeqRef.current;
        if (!stillWanted()) return 0;
        staleSnapshotRef.current = true;
        setPlanWait(null);
        setThreadLoad('failed');
        return 0;
      } finally {
        window.clearTimeout(early);
      }
    },
    [handleThreadGone, showChanges, showSetup, showWorkspace, tellTeam]
  );

  /** The message is out, so its text no longer waits in the prompt box. */
  const forgetSentText = useCallback((sent: SentMessage) => {
    if (readDraft(sent.threadId).trim() !== sent.prompt) return;
    writeDraft(sent.threadId, '');
    if (activeThreadIdRef.current === sent.threadId) setDraft('');
  }, []);

  // Apply incoming SSE event incrementally
  const [liveText] = useState(
    () =>
      new LiveText((grow, seq) => {
        setMessages(grow);
        setLatestSeq((prev) => Math.max(prev, seq));
      })
  );
  const applySseEvent = useCallback(
    (ev: ThreadSSEEvent) => {
      reloadsRef.current = 0;
      if (liveText.add(ev)) return;
      liveText.flush();
      setLatestSeq((prev) => Math.max(prev, ev.seq));
      const p = ev.payload;
      if (p.run) keepRunNames([p.run as RunRecord]);

      switch (ev.type) {
        case 'run.routed': {
          const run = p.run as RunRecord | undefined;
          const routeDecision = parseRouteDecision(p.routeDecision);
          if (run) {
            const normalized = normalizeRunRecord(run);
            const nextRun =
              routeDecision && !parseRouteDecision(normalized.configSnapshot?.routing)
                ? {
                    ...normalized,
                    configSnapshot: { ...normalized.configSnapshot, routing: routeDecision },
                  }
                : normalized;
            setRuns((prev) =>
              prev.some((r) => r.id === nextRun.id)
                ? prev.map((r) => (r.id === nextRun.id ? { ...r, ...nextRun } : r))
                : [...prev, nextRun]
            );
          } else if (ev.runId && routeDecision) {
            setRuns((prev) =>
              prev.map((r) =>
                r.id === ev.runId
                  ? {
                      ...r,
                      configSnapshot: { ...(r.configSnapshot ?? {}), routing: routeDecision },
                    }
                  : r
              )
            );
          }
          break;
        }

        case 'run.started': {
          const run = p.run as RunRecord | undefined;
          const promptMessage = readRunPromptMessage(p);
          const routeDecision = parseRouteDecision(p.routeDecision);
          // Something new in an archived conversation brings it back to the list.
          setActiveThread((prev) => (prev?.archived ? { ...prev, archived: false } : prev));
          if (run) {
            const normalized = normalizeRunRecord(run);
            const nextRun =
              routeDecision && !parseRouteDecision(normalized.configSnapshot?.routing)
                ? {
                    ...normalized,
                    configSnapshot: { ...normalized.configSnapshot, routing: routeDecision },
                  }
                : normalized;
            setRuns((prev) =>
              prev.some((r) => r.id === nextRun.id)
                ? prev.map((r) => (r.id === nextRun.id ? { ...r, ...nextRun } : r))
                : [...prev, nextRun]
            );
          }
          if (promptMessage) {
            setMessages((prev) =>
              prev.some((m) => m.id === promptMessage.id) ? prev : [...prev, promptMessage]
            );
            const sentPictures = (p.attachments ?? []) as AttachmentInfo[];
            if (sentPictures.length > 0) {
              setPictures((prev) => [
                ...prev.filter((old) => old.messageId !== promptMessage.id),
                ...sentPictures,
              ]);
            }
            onFilesGiven(ev.threadId, (p.givenFiles ?? []) as GivenFile[]);
            const sent = sentRef.current;
            if (sent?.threadId === ev.threadId && sent.prompt === promptMessage.content) {
              sent.started = true;
              forgetSentText(sent);
            }
          }
          void refreshThreads();
          break;
        }

        case 'run.interrupted':
          // The server was gone and closed everything that was open, so all of it is read again.
          reloadThread();
          void refreshThreads();
          break;

        case 'run.degraded':
        case 'run.paused':
        case 'run.completed': {
          const run = p.run as RunRecord | undefined;
          const status = (p.status as RunRecord['status'] | undefined) ?? run?.status;
          const runId = (p.runId as string | undefined) ?? ev.runId ?? run?.id;
          if (run) {
            const normalized = normalizeRunRecord(run);
            setRuns((prev) =>
              prev.some((r) => r.id === normalized.id)
                ? prev.map((r) =>
                    r.id === normalized.id
                      ? {
                          ...r,
                          ...normalized,
                          configSnapshot: {
                            ...r.configSnapshot,
                            ...normalized.configSnapshot,
                            routing:
                              parseRouteDecision(normalized.configSnapshot?.routing) ??
                              r.configSnapshot?.routing,
                          },
                        }
                      : r
                  )
                : [...prev, normalized]
            );
          } else if (runId && status) {
            setRuns((prev) =>
              prev.map((r) =>
                r.id === runId
                  ? {
                      ...r,
                      status,
                      errorMessage:
                        typeof p.errorMessage === 'string' ? p.errorMessage : r.errorMessage,
                      finishedAt: ev.type === 'run.completed' ? Date.now() : r.finishedAt,
                    }
                  : r
              )
            );
          }
          if (ev.type !== 'run.degraded') {
            void refreshThreads();
          }
          break;
        }

        case 'round.started':
        case 'round.completed': {
          const round = p.round as RunRoundRecord | undefined;
          if (round) {
            setRounds((prev) =>
              prev.some((r) => r.id === round.id)
                ? prev.map((r) => (r.id === round.id ? { ...r, ...round } : r))
                : [...prev, round]
            );
          } else if (typeof p.roundId === 'string') {
            const roundId = p.roundId;
            const status =
              (p.status as RunRoundRecord['status'] | undefined) ??
              (ev.type === 'round.completed' ? 'completed' : 'running');
            setRounds((prev) =>
              prev.map((r) =>
                r.id === roundId
                  ? {
                      ...r,
                      status,
                      finishedAt:
                        ev.type === 'round.completed' ? (r.finishedAt ?? Date.now()) : r.finishedAt,
                    }
                  : r
              )
            );
          }
          break;
        }

        case 'message.started': {
          const msg = p.message as MessageRecord | undefined;
          if (msg) {
            setMessages((prev) =>
              prev.some((m) => m.id === msg.id)
                ? prev.map((m) => (m.id === msg.id ? msg : m))
                : [...prev, msg]
            );
          }
          break;
        }

        case 'message.place': {
          const { messageId, queuedAt, gotPlaceAt } = p as Partial<
            Pick<MessageRecord, 'queuedAt' | 'gotPlaceAt'> & { messageId: string }
          >;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? { ...m, queuedAt: queuedAt ?? m.queuedAt, gotPlaceAt: gotPlaceAt ?? m.gotPlaceAt }
                : m
            )
          );
          break;
        }

        case 'message.stage':
          setAnswerNotes((prev) => withNote(prev, p as unknown as MessageStage));
          break;

        case 'message.activity': {
          const messageId = p.messageId as string | undefined;
          const activity = p.activity as ToolActivity | undefined;
          const citation = p.citation as Citation | undefined;
          if (messageId) {
            setMessages((prev) =>
              prev.map((m) => (m.id === messageId ? addActivity(m, activity, citation) : m))
            );
          }
          break;
        }

        case 'message.done': {
          const msg = p.message as MessageRecord | undefined;
          if (msg) {
            setMessages((prev) =>
              prev.some((m) => m.id === msg.id)
                ? prev.map((m) => (m.id === msg.id ? msg : m))
                : [...prev, msg]
            );
          } else if (typeof p.messageId === 'string') {
            const id = p.messageId;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === id
                  ? {
                      ...m,
                      status: (p.status as MessageRecord['status']) ?? 'completed',
                      content: typeof p.content === 'string' ? p.content : m.content,
                      parsedVerdictJson:
                        typeof p.parsedVerdictJson === 'string'
                          ? p.parsedVerdictJson
                          : m.parsedVerdictJson,
                    }
                  : m
              )
            );
          }
          break;
        }

        case 'steer.queued':
        case 'steer.applied': {
          const msg = isMessageRecord(p.message) ? p.message : undefined;
          const queuedId = typeof p.messageId === 'string' ? p.messageId : undefined;
          const queuedContent = typeof p.content === 'string' ? p.content : undefined;
          const steerMessage =
            msg ??
            (ev.type === 'steer.queued' && queuedId && queuedContent
              ? buildQueuedSteerMessage(ev, queuedId, queuedContent)
              : undefined);
          if (steerMessage) {
            setMessages((prev) =>
              prev.some((m) => m.id === steerMessage.id) ? prev : [...prev, steerMessage]
            );
          }
          if (
            ev.type === 'steer.applied' &&
            typeof p.appliedTo === 'string' &&
            p.appliedTo !== 'queued'
          ) {
            pushToast('Your note was passed on.');
          }
          break;
        }

        case 'decision.resolved': {
          const messageId = p.messageId as string | undefined;
          const resolvedOptionId = p.optionId as string | undefined;
          const resolvedLabel = p.label as string | undefined;
          if (messageId && resolvedOptionId) {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== messageId) return m;
                const verdict = parseSynthesisVerdict(m.parsedVerdictJson);
                if (!verdict?.decision_card) return m;
                const updated = {
                  ...verdict,
                  decision_card: {
                    ...verdict.decision_card,
                    resolvedOptionId,
                    resolvedLabel: resolvedLabel ?? verdict.decision_card.resolvedLabel,
                    resolvedAt: Date.now(),
                  },
                };
                return { ...m, parsedVerdictJson: JSON.stringify(updated) };
              })
            );
          }
          void refreshThreads();
          break;
        }

        case 'brief.updated': {
          const briefMd = p.briefMd as string | undefined;
          if (typeof briefMd === 'string') {
            setActiveThread((prev) =>
              prev ? { ...prev, briefMd, briefUpdatedAt: Date.now() } : prev
            );
          }
          break;
        }

        case 'thread.updated': {
          const thread = p.thread as ThreadRecord | undefined;
          if (thread) {
            // Another device chose a team here, or went on without one.
            const news = !sameChoice(thread.team ?? null, teamNowRef.current);
            const ownNews = savingChoicesRef.current || untoldTeamRef.current?.threadId === thread.id;
            if (news && !ownNews) showSetup(thread);
            setActiveThread(thread);
            const stored = p.library as ChosenView | undefined;
            if (stored) setExtras((prev) => ({ ...prev, library: stored }));
          } else if (typeof p.title === 'string') {
            const title = p.title;
            setActiveThread((prev) => (prev ? { ...prev, title } : prev));
          }
          void refreshThreads();
          break;
        }

        case 'provider.status': {
          const { health, linked } = p as { health?: ProviderHealth; linked?: LinkedView };
          if (linked) setProviders((prev) => withLinkedView(prev, linked));
          else if (health) {
            setProviders((prev) =>
              prev.some((h) => h.provider === health.provider)
                ? prev.map((h) => (h.provider === health.provider ? health : h))
                : [...prev, health]
            );
          }
          break;
        }

        case 'usage.updated': {
          const provider = p.provider as ProviderId | undefined;
          const windows = p.windows as UsageWindow[] | undefined;
          if (provider && Array.isArray(windows)) {
            setUsage((prev) => mergeUsageWindows(prev, provider, windows));
          }
          break;
        }

        case 'waiting.updated': {
          const asked = (waitingAskRef.current += 1);
          void api
            .getWaiting(ev.threadId)
            .then((res) => {
              const isNewest = waitingAskRef.current === asked;
              if (isNewest && activeThreadIdRef.current === ev.threadId) setWaiting(res.waiting);
            })
            .catch(() => {
              // The line is right again when the conversation is loaded the next time.
            });
          break;
        }

        case 'workflow.updated':
        case 'schedule.updated': {
          const asked = (extrasAskRef.current += 1);
          void api
            .getExtras(ev.threadId)
            .then((now) => {
              const isNewest = extrasAskRef.current === asked;
              if (isNewest && activeThreadIdRef.current === ev.threadId) setExtras(now);
            })
            .catch(() => {
              // They are right again when the conversation is loaded the next time.
            });
          break;
        }

        case 'changes.updated': {
          reloadChangesSoon();
          const changedFiles = p.files;
          if (typeof changedFiles !== 'number') break;
          setThreads((prev) => prev.map((t) => (t.id === ev.threadId ? { ...t, changedFiles } : t)));
          break;
        }

        case 'tools.updated': {
          reloadCallsSoon();
          const waitingCalls = p.waiting;
          if (typeof waitingCalls !== 'number') break;
          setThreads((prev) => prev.map((t) => (t.id === ev.threadId ? { ...t, waitingCalls } : t)));
          break;
        }

        case 'memory.updated': {
          reloadMemorySoon();
          break;
        }

        case 'machine.updated': {
          const { machine = null, wait = null, project, hasMoments, wentBackAt } = p as Partial<MachineNews>;
          onWorkspaceNews(ev.threadId, {
            machine, wait, ...(project ? { project } : {}), ...(hasMoments ? { hasMoments } : {}), ...(wentBackAt === undefined ? {} : { wentBackAt }),
          });
          break;
        }

        case 'machine_step.updated': {
          if (p.step) onWorkspaceStep(p.step as MachineStep);
          break;
        }

        case 'run.notice': {
          if (typeof p.message === 'string') {
            showNotice(ev.threadId, p.message);
          }
          break;
        }

        case 'team.plan': {
          const plan = p.plan;
          const items = Array.isArray(p.workItems) ? (p.workItems as WorkItemRecord[]) : [];
          const runId = ev.runId ?? (typeof p.runId === 'string' ? p.runId : undefined);
          if (runId && plan) {
            setRuns((prev) =>
              prev.map((r) =>
                r.id === runId
                  ? {
                      ...r,
                      planJson: JSON.stringify(plan),
                      moderatorAgent: (p.lead as ProviderId | undefined) ?? r.moderatorAgent,
                    }
                  : r
              )
            );
          }
          if (items.length > 0) {
            setWorkItems((prev) => mergeWorkItems(prev, items));
          }
          break;
        }

        case 'team.plan.waiting':
        case 'team.plan.approved': {
          const waiting = ev.type === 'team.plan.waiting';
          const runId = ev.runId ?? (typeof p.runId === 'string' ? p.runId : undefined);
          if (!runId) break;
          setRuns((prev) =>
            prev.map((r) =>
              r.id === runId
                ? {
                    ...r,
                    status: waiting ? 'waiting_steer' : 'running',
                    planJson: p.plan ? JSON.stringify(p.plan) : r.planJson,
                  }
                : r
            )
          );
          if (Array.isArray(p.workItems)) {
            // The owner may have dropped parts or changed who does them.
            const items = p.workItems as WorkItemRecord[];
            setWorkItems((prev) => [...prev.filter((item) => item.runId !== runId), ...items]);
          }
          setPlanWait(
            waiting
              ? {
                  runId,
                  deadlineMs: typeof p.deadlineMs === 'number' ? p.deadlineMs : null,
                  participants: p.participants as ProviderId[] | undefined,
                }
              : null
          );
          // The list says who waits for the owner, also for the conversation that is open.
          void refreshThreads();
          if (!waiting && p.by === 'timeout' && !typedAtPlan(readPlanDraft(runId))) {
            const { questions } = (p.plan ?? {}) as Partial<TeamPlan>;
            pushToast(
              questions?.length
                ? 'Nobody answered, so the team started with its own assumptions.'
                : 'Nobody changed the plan, so the team started.',
            );
          }
          break;
        }

        case 'team.subtask.started':
        case 'team.subtask.done':
        case 'team.subtask.reassigned':
          setWorkItems((prev) => withPartEvent(prev, ev.type, p));
          break;

        case 'team.question': {
          const question = p.question as TeamQuestion | undefined;
          if (question?.id) setTeamQuestions((prev) => withTeamQuestion(prev, question));
          break;
        }

        case 'team.review': {
          const runId = ev.runId ?? (typeof p.runId === 'string' ? p.runId : undefined);
          if (runId && typeof p.artifactMd === 'string') {
            setRuns((prev) =>
              prev.map((r) => (r.id === runId ? { ...r, artifactMd: p.artifactMd as string } : r))
            );
          }
          break;
        }

        case 'team.converged': {
          const runId = ev.runId ?? (typeof p.runId === 'string' ? p.runId : undefined);
          if (runId && typeof p.artifactMd === 'string') {
            setRuns((prev) =>
              prev.map((r) => (r.id === runId ? { ...r, artifactMd: p.artifactMd as string } : r))
            );
          }
          break;
        }

        case 'sync_required':
          break;
      }
    },
    [
      forgetSentText, liveText, onFilesGiven, onWorkspaceNews, onWorkspaceStep, pushToast, refreshThreads, reloadCallsSoon, reloadChangesSoon,
      reloadMemorySoon, reloadThread, showNotice, showSetup,
    ]
  );

  // Manage active thread load + ThreadEventStream lifecycle
  useEffect(() => {
    const opened = openedThreadIdRef.current !== activeThreadId;
    openedThreadIdRef.current = activeThreadId;
    if (opened) reloadsRef.current = 0;

    if (!canViewApp || !activeThreadId || shownThreadIdRef.current !== activeThreadId) {
      shownThreadIdRef.current = null;
      staleSnapshotRef.current = false;
      setActiveThread(null);
      setRuns([]);
      setRounds([]);
      setMessages([]);
      setPictures([]);
      setWorkItems([]);
      setTeamQuestions([]);
      showChanges([]);
      setExtras(NO_EXTRAS);
      setLatestSeq(0);
      setCustomRelay([]);
      setPlanWait(null);
      setWaiting(null);
      showWorkspace(activeThreadId);
      setThreadLoad((prev) =>
        !canViewApp || !activeThreadId ? 'ready' : prev === 'failed' && !opened ? prev : 'loading'
      );
    }
    if (!canViewApp || !activeThreadId) return;

    let cancelled = false;
    let stream: ThreadEventStream | null = null;
    let reloadTimer: number | undefined;
    const reloadSoon = () => {
      const wait = reloadsRef.current === 0 ? 0 : Math.min(30_000, 1000 * 2 ** reloadsRef.current);
      reloadsRef.current += 1;
      window.clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(reloadThread, wait);
    };

    // The stream always starts where the loaded conversation ends. Loading again while it is open
    // could replace newer text with older text, so a reload closes it and opens a new one.
    const stillWanted = () => !cancelled && activeThreadIdRef.current === activeThreadId;
    void loadThreadSnapshot(activeThreadId, stillWanted).then((snapshotSeq) => {
      if (snapshotSeq === null || !stillWanted() || !canUseLiveSession) return;
      stream = new ThreadEventStream({
        threadId: activeThreadId,
        initialSeq: snapshotSeq,
        onEvent: applySseEvent,
        onSyncRequired: reloadSoon,
        onStateChange: (state) => {
          setConnectionState(state);
          if (state !== 'connected' || !staleSnapshotRef.current) return;
          reloadSoon();
          void refreshThreads();
        },
      });
    });

    return () => {
      cancelled = true;
      window.clearTimeout(reloadTimer);
      stream?.close();
      liveText.flush();
    };
  }, [
    canViewApp,
    canUseLiveSession,
    activeThreadId,
    reloadCount,
    reloadThread,
    loadThreadSnapshot,
    applySseEvent,
    liveText,
    refreshThreads,
    showChanges,
    showWorkspace,
  ]);

  // Keeps the copy on this device up to date, for when the Mac cannot be reached.
  useEffect(() => {
    if (!canUseLiveSession || gone || !activeThread || activeThread.id !== activeThreadId) return;
    if (shownThreadIdRef.current !== activeThreadId || staleSnapshotRef.current) return;
    // Without its messages it would look like a conversation that never began.
    if (messages.length === 0) return;
    const save = () =>
      void saveCachedThreadSnapshot({
        threadId: activeThread.id,
        thread: activeThread,
        runs,
        rounds,
        messages,
        attachments: pictures,
        workItems,
        teamQuestions,
        changeSets: changes.stored.map(forDevice),
        extras,
        latestSeq,
      });
    // While agents write, the next change is never far away.
    const timer = window.setTimeout(save, runs.some((r) => isRunActive(r.status)) ? 1500 : 0);
    const saveNow = () => {
      if (document.visibilityState === 'hidden') save();
    };
    document.addEventListener('visibilitychange', saveNow);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', saveNow);
    };
  }, [
    canUseLiveSession,
    gone,
    activeThreadId,
    activeThread,
    runs,
    rounds,
    messages,
    pictures,
    workItems,
    teamQuestions,
    changes.stored,
    extras,
    latestSeq,
  ]);

  // The event stream reports on the open conversation only. For the others, and for the connection
  // while none is open, somebody has to look.
  const offlineStart = Boolean(authStatus?.offlineCache || authStatus?.noAnswer);
  const streamed = canUseLiveSession && Boolean(activeThreadId);
  const workElsewhere = describeWorkElsewhere(threads, activeThreadId);
  const othersWorking = workElsewhere !== null;
  useEffect(() => {
    if (!canViewApp && !offlineStart) return;
    const check = () => {
      if (document.visibilityState === 'hidden') return;
      if (offlineStart) void checkAuthAndBootstrap(true);
      else void refreshThreads();
    };
    if (!offlineStart && !streamed) check();
    const timer = window.setInterval(() => {
      if (!streamed || othersWorking) check();
    }, LOOK_AGAIN_MS);
    window.addEventListener('online', check);
    window.addEventListener('offline', check);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', check);
      window.removeEventListener('offline', check);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [
    canViewApp,
    streamed,
    othersWorking,
    offlineStart,
    checkAuthAndBootstrap,
    refreshThreads,
  ]);

  // An agent that has to rest is back after a while, and nobody reports that either.
  const someNotReady = providers.some((p) => !p.ready);
  useEffect(() => {
    if (!canUseLiveSession) return;
    const look = () => {
      if (document.visibilityState === 'visible') void refreshHealth();
    };
    const timer = someNotReady ? window.setInterval(look, 60_000) : undefined;
    document.addEventListener('visibilitychange', look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
    };
  }, [canUseLiveSession, someNotReady, refreshHealth]);

  useEffect(() => {
    if (canUseLiveSession && drawerOpen) void refreshThreads();
  }, [canUseLiveSession, drawerOpen, refreshThreads]);

  const readableMessages = useMemo(
    () => withWaiting(withPeerNames(messages, rounds), toolCalls.calls),
    [messages, rounds, toolCalls.calls]
  );

  // Keep an open agent inspector in sync with live streamed output
  useEffect(() => {
    setFullscreenItem((prev) => {
      if (!prev || prev.kind !== 'markdown' || !prev.messageId) return prev;
      const live = readableMessages.find((m) => m.id === prev.messageId);
      const text = live ? visibleText(live) : prev.markdown;
      return text === prev.markdown ? prev : { ...prev, markdown: text };
    });
  }, [readableMessages]);

  // Derived active run
  const activeRun = useMemo(() => {
    let current: RunRecord | null = null;
    for (const run of runs) {
      if (!isRunActive(run.status)) continue;
      if (!current || run.startedAt >= current.startedAt) current = run;
    }
    return current;
  }, [runs]);
  // Before each step of a workflow nothing is being written for a moment. The message box stays the
  // one for notes, and a note to the run before it reaches the step.
  const workflowAtWork = extras.workflows.find(({ state }) => state === 'working');
  const atWork = Boolean(activeRun || workflowAtWork);
  const noteRun = activeRun ?? runs.find(({ id }) => id === workflowAtWork?.runIds.at(-1)) ?? null;
  atWorkRef.current = atWork;
  const lastRun = runs.reduce<RunRecord | null>(
    (last, run) => (last && last.startedAt > run.startedAt ? last : run),
    null
  );

  // What was on screen when a run ended counts as read, with the events that follow its end.
  const readableSeq =
    canUseLiveSession && !activeRun && activeThread?.id === activeThreadId ? latestSeq : 0;
  useEffect(() => {
    if (!activeThreadId || readableSeq === 0) return;
    let timer: number | undefined;
    const markRead = () => {
      window.clearTimeout(timer);
      const done = readUpToRef.current;
      if (document.visibilityState === 'hidden') return;
      if (done?.threadId === activeThreadId && done.seq >= readableSeq) return;
      timer = window.setTimeout(() => {
        readUpToRef.current = { threadId: activeThreadId, seq: readableSeq };
        void api
          .markThreadRead(activeThreadId, readableSeq)
          .then(() => refreshThreads())
          .catch(() => {});
      }, 150);
    };
    markRead();
    document.addEventListener('visibilitychange', markRead);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', markRead);
    };
  }, [activeThreadId, readableSeq, refreshThreads]);

  useEffect(() => {
    setFullscreenItem(null);
    setChangesOpen(null);
  }, [activeThreadId]);

  // Thrown away or applied on another device while it was open here.
  const openSetIsGone = changesOpen !== null && !changes.sets.some((set) => set.id === changesOpen.setId);
  useEffect(() => {
    if (openSetIsGone) closeChanges();
  }, [openSetIsGone, closeChanges]);

  // What holds the changes back ends with the run, or on the Mac, where nobody reports it.
  const hasChanges = changes.sets.length > 0;
  const agentsWork = runs.some((run) => isRunActive(run.status));
  useEffect(() => {
    if (!canUseLiveSession || !hasChanges) return;
    if (!agentsWork) reloadChangesSoon();
    const look = () => {
      if (document.visibilityState === 'visible') reloadChangesSoon();
    };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [canUseLiveSession, hasChanges, agentsWork, reloadChangesSoon]);
  // The list of the folders is asked for more often, and says first that one is there again.
  const waitsForFolder = changes.sets.some(({ blocked }) => blocked === 'folder_missing' || blocked === 'folder_closed');
  const folders = JSON.stringify(access?.projects);
  useEffect(() => {
    if (canUseLiveSession && waitsForFolder) reloadChangesSoon();
  }, [canUseLiveSession, waitsForFolder, folders, reloadChangesSoon]);

  // Messages at the bottom of the screen float above the prompt box, however tall that is.
  const dockRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const dock = dockRef.current;
    if (!dock || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      document.documentElement.style.setProperty('--dock-height', `${dock.offsetHeight}px`);
    });
    observer.observe(dock);
    return () => observer.disconnect();
  }, [canViewApp, authLoading]);

  const mentionOverride = useMemo(() => whoIsCalled(draft, providers), [draft, providers]);

  const savedTeams = useSavedTeams({
    live: canUseLiveSession,
    allowed: canViewApp,
    shown: modeSheetOpen || teamsSheet.open || !activeThreadId,
    onToast: pushToast,
  });
  const library = useLibrary({
    live: canUseLiveSession,
    allowed: canViewApp,
    shown: librarySheet.open || modeSheetOpen || !activeThreadId,
    threadId: draftThreadId,
    createdThreadId,
    stored: draftThreadId ? extras.library : NO_EXTRAS.library,
    onStored: (threadId, stored) => {
      if (activeThreadIdRef.current === threadId) setExtras((prev) => ({ ...prev, library: stored }));
    },
    onToast: pushToast,
  });
  const schedules = useSchedules({
    live: canUseLiveSession,
    allowed: canViewApp,
    // “New conversation” makes one at once, so the empty screen is a conversation without messages as well.
    shown: librarySheet.open || editedSchedule !== null || !activeThreadId || (threadLoad === 'ready' && messages.length === 0),
    openTask: editedSchedule?.task ?? extras.task,
  });

  /** What is switched on for a conversation that does not exist yet. */
  const newServices = {
    // One of the two at most, and the workspace is what was switched on last.
    ...(newMachine?.isOn
      ? { machine: { knowsYou: newMachine.knowsYou, ...(newMachine.project ? { project: choiceOf(newMachine.project) } : {}) } }
      : services?.forNewThread.length
        ? { connections: services.forNewThread }
        : {}),
  };

  // A team chosen on the start screen waits there no longer when another conversation is opened.
  useEffect(() => {
    if (!draftThreadId || !newTeam) return;
    setNewTeam(null);
    setNewChoices({ ...NEW_CONVERSATION });
  }, [draftThreadId, newTeam]);

  // Actions

  /** An answer about a conversation only counts while that conversation is open. */
  const showThread = useCallback((thread: ThreadRecord) => {
    setActiveThread((prev) => (prev?.id === thread.id ? thread : prev));
  }, []);

  const persistThreadDefaults = useCallback(
    async (patch: {
      defaultAgents?: ProviderId[];
      defaultMode?: RunMode;
      defaultQuality?: QualityTier;
      councilConfig?: CouncilConfig;
      relayConfig?: RelayStepConfig[];
    }) => {
      if (!activeThreadId || gone) return;
      try {
        await tellTeam(activeThreadId);
        const updated = await api.updateThread(activeThreadId, patch);
        showThread(updated);
      } catch {
        // Non-fatal
      }
    },
    [activeThreadId, gone, showThread, tellTeam]
  );

  const currentThread =
    activeThread?.id === activeThreadId
      ? activeThread
      : (threads.find((t) => t.id === activeThreadId) ?? null);
  const choices = activeThreadId && !gone ? readChoices(currentThread) : newChoices;
  const choicesLoading = Boolean(activeThreadId) && !currentThread;
  const machineHere = draftThreadId ? (currentThread?.machine ?? null) : newMachine;
  /** What the Mac has not said counts as it was. Where workspaces are off, the switch of a conversation does nothing. */
  const hasWorkspace = machineHere?.isOn === true && (workspaces.overview === null || workspaces.overview.setup?.isOn === true);
  const { given: filesGiven } = workspaces;
  const inWorkspace = useMemo(
    () => ({ runs: new Set(runs.filter(isInWorkspace).map(({ id }) => id)), without: whyWithout(runs), given: filesGiven }),
    [runs, filesGiven],
  );
  const { runs: workspaceRuns } = inWorkspace;
  /** The copy of a folder in the workspace, here or in the next conversation. */
  const project = projectState({
    threadId: draftThreadId,
    workspaces,
    isNew: newMachine?.project ?? null,
    onNew: (chosen) => setNewMachine((prev) => prev && { isOn: prev.isOn, knowsYou: prev.knowsYou, ...(chosen ? { project: chosen } : {}) }),
    credentialId: services?.overview?.yesKey?.credentialId ?? null,
  });
  const projectHere = hasWorkspace ? project.here : null;
  /** Neither a folder nor a connection is read here any more. */
  const isApart = machineHere?.isOn === true || (draftThreadId !== null && machineHere !== null && workspaceRuns.size > 0);
  const teamNow = draftThreadId ? (currentThread?.team ?? null) : newTeam;
  teamNowRef.current = teamNow;

  /** Shows a change to the open conversation at once, saves it after those before it, and takes it back when that fails. */
  const saveInTurn = <T extends Partial<ThreadRecord>>(
    threadId: string,
    { values, before, save, whyNot, onFail }: {
      values: T;
      before: T;
      /** What it resolves to is shown instead of `values`. */
      save: () => Promise<Partial<ThreadRecord> | void>;
      whyNot: (err: unknown) => string | null;
      onFail?: () => void;
    },
  ) => {
    const show = (shown: Partial<ThreadRecord>) => {
      setActiveThread((prev) => (prev?.id === threadId ? { ...prev, ...shown } : prev));
      setThreads((prev) => prev.map((t) => (t.id === threadId ? { ...t, ...shown } : t)));
    };
    show(values);
    const earlier = savingChoicesRef.current ?? Promise.resolve(true);
    const saving: Promise<boolean> = earlier.then(async () => {
      try {
        const saved = await save();
        // The conversation may have been loaded again meanwhile, from before this change.
        if (savingChoicesRef.current === saving) show(saved ?? values);
        return true;
      } catch (err) {
        const words = whyNot(err);
        if (words === null) return true;
        show(before);
        onFail?.();
        pushToast(words);
        return false;
      }
    });
    savingChoicesRef.current = saving;
    void saving.finally(() => {
      if (savingChoicesRef.current === saving) savingChoicesRef.current = null;
    });
  };

  const changeChoices = (asked: ChoicePatch, onFail?: () => void) => {
    // A saved team or something from the library can bring a folder along. It never goes together with the workspace.
    const wanted = isApart && asked.workspaceId ? { ...asked, workspaceId: null, changeFiles: false } : asked;
    if (wanted !== asked) pushToast('A project folder does not go together with the workspace, so it stays off.', { durationMs: 6000 });
    const patch = withFolderChange(wanted, choices);
    if (!activeThreadId || gone) {
      setNewChoices((prev) => readChoices({ ...prev, ...patch }));
      if (patch.team !== undefined) setNewTeam(patch.team);
      return;
    }
    const threadId = activeThreadId;
    const now = { team: null, ...currentThread, ...choices } as ThreadRecord;
    const before = Object.fromEntries(
      Object.keys(patch).map((key) => [key, now[key as keyof ChoicePatch]])
    ) as ChoicePatch;
    saveInTurn(threadId, {
      values: patch,
      before,
      onFail,
      save: async () => {
        if (patch.team) untoldTeamRef.current = null;
        else await tellTeam(threadId);
        await api.updateThread(threadId, patch);
      },
      whyNot: (err) => {
        if (patch.team && err instanceof ApiClientError && err.status === 0) {
          untoldTeamRef.current = { threadId, patch };
          return null;
        }
        // Only the Mac knows which of its folders is in the way, and what to do about it.
        const reason =
          err instanceof ApiClientError &&
          (err.code === 'CHANGES_WAITING' || err.code === 'CHANGES_CLOSED' || err.problem === 'machine_not_together');
        return reason ? err.message : 'Could not save that. Nothing was changed.';
      },
    });
  };

  /** Switches the workspace of the open conversation, or of the next one. What never goes together with it goes off. */
  const changeMachine = (isOn: boolean, knowsYou = machineHere?.knowsYou ?? false) => {
    if (!draftThreadId) {
      setNewMachine((prev) => (isOn ? { ...prev, isOn, knowsYou } : null));
      if (!isOn) return;
      setNewChoices((prev) => ({ ...prev, workspaceId: null, changeFiles: false }));
      for (const { id } of servicesOn) void services?.switchOff(id);
      return;
    }
    const threadId = draftThreadId;
    const machine = { isOn, knowsYou };
    saveInTurn<Partial<ThreadRecord>>(threadId, {
      values: { machine, ...(isOn ? { workspaceId: null, changeFiles: false, connections: undefined } : {}) },
      before: {
        machine: currentThread?.machine, workspaceId: currentThread?.workspaceId ?? null, changeFiles: currentThread?.changeFiles ?? false,
        connections: currentThread?.connections,
      },
      save: async () => {
        const saved = await (isOn ? machinesApi.switchOn(threadId, knowsYou) : machinesApi.switchOff(threadId));
        void workspaces.refresh();
        if (isOn) void services?.refresh();
        return { ...(isOn ? { workspaceId: null, changeFiles: false, connections: undefined } : {}), machine: saved.machine };
      },
      whyNot: whatHappened,
    });
  };

  const showLocal = (setup: Omit<TeamSetup, 'webAccess' | 'workspaceId'>) => {
    setIntent(setup.intent);
    if (draftThreadId) writeStoredIntent(draftThreadId, setup.intent);
    setSelectedAgents(setup.agents);
    setQuality(setup.quality);
    setCouncilConfig(setup.councilConfig);
    setCustomRelay(setup.relayConfig);
  };

  /** Whoever chooses a way of asking wants that one, and no longer the workflow that was chosen before. */
  const leaveWorkflow = () => {
    const { workflow } = library.chosen;
    if (workflow) library.takeOff(workflow.item.id);
  };

  /** Sets everything the team decides, as if the owner had tapped it. */
  const applyTeam = (team: ThreadTeam) => {
    leaveWorkflow();
    const patch = patchForTeam(team, councilConfig, access);
    const before = { intent, agents: selectedAgents, quality, councilConfig, relayConfig: customRelay };
    const chosen = {
      intent: intentOf(team.mode, team.agents),
      agents: patch.defaultAgents,
      quality: patch.defaultQuality,
      councilConfig: patch.councilConfig,
      relayConfig: patch.relayConfig,
    };
    agentSelectionLockedRef.current = true;
    showLocal(chosen);
    const threadId = activeThreadId;
    changeChoices(patch, () => {
      if (activeThreadIdRef.current === threadId) showLocal(before);
    });
    if (team.workspaceId !== patch.workspaceId) {
      pushToast('The project folder of this team is not there any more, so it starts without it.', {
        durationMs: 6000,
      });
    }
  };

  /** Tapping the chosen team once more takes it out again. */
  const toggleTeam = (team: SavedTeam) => {
    if (team.id !== teamNow?.id || teamChanged) {
      applyTeam(team);
      return;
    }
    changeChoices({ webAccess: false, workspaceId: null, team: null });
    setQuality('fast');
    void persistThreadDefaults({ defaultQuality: 'fast' });
    applyIntent('auto');
  };

  const available = listAvailableAgents(providers);
  /** The app takes no linked AI into a team by itself, so with one of them the owner says who takes part. */
  const picksTeam = teamNow !== null || linkedOnes(available).length > 0;
  // A team keeps the agents it was given; whoever is missing is named above the prompt box.
  const chosenAgents = teamNow
    ? selectedAgents.filter((id) => available.includes(id))
    : usableAgents(selectedAgents, providers);
  /** The steps of a workflow say who answers and how. What is chosen for other messages rests as long. */
  const castHere = (workflow: LibraryEntry) => castNow(workflow, providers, usage, services?.overview);
  const nextWorkflow = library.chosen.workflow && castHere(library.chosen.workflow);
  /** The agents that may answer the next message. */
  const nextAgents: ProviderId[] =
    nextWorkflow?.agents ??
    mentionOverride ??
    (intent === 'auto'
      ? listByItself(providers)
      : intent === 'team' && !picksTeam
        ? listReadyProviders(providers)
        : intent === 'relay'
          ? [...new Set(relayConfig.map((step) => step.agentId))]
          : intent === 'single'
            ? (teamNow ? selectedAgents : chosenAgents).slice(0, 1)
            : chosenAgents);
  const setup: TeamSetup = {
    intent,
    agents: teamNow ? selectedAgents : intent === 'team' && !picksTeam ? listReadyProviders(providers) : chosenAgents,
    quality,
    councilConfig,
    relayConfig,
    webAccess: choices.webAccess,
    workspaceId: choices.workspaceId,
  };
  const teamChanged = teamNow !== null && isChanged(teamNow, setup);
  const teamDeleted =
    savedTeams.loaded && !savedTeams.teams.some((team) => team.id === teamNow?.id);
  // Said only once: below for a single agent, and by the last answer when it did without the same one.
  const teamAbsent =
    mentionOverride || intent === 'single'
      ? null
      : describeAbsent(
          intent === 'relay' ? nextAgents : selectedAgents,
          providers,
          lastRun ? readRunRouteDecision(lastRun)?.leftOut : undefined
        );
  /** What a linked AI adds to that: where the message goes, or why it goes nowhere. */
  const asksAuto = !nextWorkflow && !mentionOverride && intent === 'auto';
  const stop: Obstacle | null =
    nextWorkflow || noReadyProviders(providers) || (teamNow && !mentionOverride)
      ? null
      : asksAuto
        ? whyNobodyByItself(providers)
        : (sayNotLinked(nextAgents, providers) ??
          (nextAgents.length === 0 && linkedViews(providers).length > 0
            ? { words: 'Choose who should answer.' }
            : null));
  const nextQuestion: NextQuestion = nextWorkflow
    ? { intent: 'workflow', agents: nextWorkflow.cast.seats.map(({ agent }) => agent) }
    : mentionOverride
      ? { intent: wayOfCalled(mentionOverride, intent), agents: mentionOverride }
      : { intent, agents: intent === 'relay' ? relayConfig.map((step) => step.agentId) : nextAgents };
  // Whoever chooses something else has answered it.
  const asksNow = askFirst?.threadId === draftThreadId && askFirst?.way === nextQuestion.intent ? askFirst : null;
  const chosenProject = findProject(access, choices.workspaceId);
  /** Several AIs side by side never share a workspace, and neither does a team or a workflow. */
  const asksWorkspace =
    !nextWorkflow && (intent === 'relay' || (intent === 'auto' && !mentionOverride) || nextAgents.length === 1) && intent !== 'team';
  const goesInWorkspace =
    hasWorkspace &&
    asksWorkspace &&
    (workspaces.overview === null ||
      nextAgents.some((id) => workspaceBlock(id, workspaces.overview!, providers) === null && mayWorkThere(id, projectHere, access)));
  const accessIneffective =
    !goesInWorkspace &&
    access !== null &&
    (choices.webAccess || chosenProject !== null || servicesOn.length > 0 || hasWorkspace) &&
    nextAgents.length > 0 &&
    describeAgentAccess(access, nextAgents, choices).every(
      (state) =>
        state.web !== null &&
        state.files !== null &&
        servicesOn.every((one) => blockOf(state.agentId, one, services!.overview!) !== null)
    );

  const canWriteNext =
    intent === 'team' ||
    (intent === 'auto' && (mentionOverride?.length ?? 1) === 1) ||
    ((intent === 'single' || intent === 'parallel') && nextAgents.length === 1);

  const applyIntent = useCallback(
    (next: ComposerIntent) => {
      setIntent(next);
      writeStoredIntent(activeThreadId, next);
      const nextMode = intentToRunMode(next);
      if (next === 'single') {
        setSelectedAgents((prev) => {
          const only = usableAgents(prev, providers).slice(0, 1);
          void persistThreadDefaults({ defaultMode: nextMode, ...(only.length > 0 ? { defaultAgents: only } : {}) });
          return only;
        });
        return;
      }
      const members = teamNowRef.current?.agents ?? [];
      const linked = linkedOnes(usableAgents(selectedAgents, providers));
      // A linked AI that was chosen stays chosen when others come along.
      const everybody = inOrder([...new Set([...linked, ...listByItself(providers)])].slice(0, MAX_AGENTS_PER_RUN));
      const keeps = linked.length > 0 && selectedAgents.length > 1;
      if (next === 'team' && members.length < 2 && !keeps) {
        const ready = everybody;
        const agents = ready.length > 0 ? ready : selectedAgents;
        setSelectedAgents(agents);
        void persistThreadDefaults({ defaultMode: 'collaborate', defaultAgents: agents });
        return;
      }
      if (selectedAgents.length < 2) {
        const ready = members.length > 1 ? members : everybody;
        if (ready.length > 1) {
          setSelectedAgents(ready);
          void persistThreadDefaults({ defaultMode: nextMode, defaultAgents: ready });
          return;
        }
      }
      void persistThreadDefaults({ defaultMode: nextMode });
    },
    [activeThreadId, persistThreadDefaults, providers, selectedAgents]
  );

  const handleToggleAgent = (id: ProviderId) => {
    agentSelectionLockedRef.current = true;
    if (intent === 'single') {
      setSelectedAgents([id]);
      void persistThreadDefaults({ defaultAgents: [id], defaultMode: 'parallel' });
      return;
    }
    const chosen = teamNow ? selectedAgents : chosenAgents;
    const exists = chosen.includes(id);
    if (exists && chosen.length === 1) {
      pushToast('At least one agent has to stay on.');
      return;
    }
    // Whoever cannot be asked any more makes room for the next choice.
    const unlinked = notLinked(chosen, providers).map(({ agent }) => agent);
    const next = exists ? chosen.filter((a) => a !== id) : [...chosen.filter((a) => !unlinked.includes(a)), id];
    if (next.length > MAX_AGENTS_PER_RUN) return;
    setSelectedAgents(next);
    void persistThreadDefaults({ defaultAgents: next });
  };

  const handleTeamSaved = (team: SavedTeam, isNew: boolean, from: boolean) => {
    const usesIt = teamNow?.id === team.id;
    if (from || (usesIt && !teamChanged)) applyTeam(team);
    pushToast(
      from
        ? `Saved. This conversation uses “${team.name}”.`
        : usesIt
          ? teamChanged
            ? 'Saved. This conversation keeps what you changed here.'
            : 'Saved. This conversation uses the new version.'
          : isNew
            ? 'Saved. Tap the team to start with it.'
            : 'Saved'
    );
  };

  const showCreatedThread = (thread: ThreadRecord) => {
    shownThreadIdRef.current = thread.id;
    setActiveThread(thread);
    setRuns([]);
    setRounds([]);
    setMessages([]);
    setPictures([]);
    setWorkItems([]);
    setTeamQuestions([]);
    showChanges([]);
    setExtras(NO_EXTRAS);
    setLatestSeq(0);
    showWorkspace(thread.id);
  };

  /** Creates a conversation and opens it. `text` moves along from the message box, and `withWorkspace` switches one on there. */
  const openNewThread = async (profileId: string | null, text = '', withWorkspace = false): Promise<ThreadRecord> => {
    // A team belongs to its conversation. The next one starts plain, or with a team of its own.
    const plain = Boolean(draftThreadId && teamNow);
    const thread = await api.createThread({
      ...(plain
        ? startingAgents(selectDefaultAgentsFromHealth(providers))
        : {
            ...startingAgents(selectedAgents),
            defaultMode: mode,
            defaultQuality: quality,
            councilConfig,
            relayConfig: customRelay,
          }),
      profileId,
      ...(draftThreadId ? NEW_CONVERSATION : { ...newChoices, team: newTeam, ...library.forThread, ...newServices }),
      ...(withWorkspace ? { machine: {} } : {}),
    });
    setNewChoices({ ...NEW_CONVERSATION });
    setNewTeam(null);
    setNewMachine(null);
    showCreatedThread(thread);
    writeStoredIntent(thread.id, plain ? 'auto' : intent);
    if (text) {
      writeDraft(thread.id, text);
      writeDraft(draftThreadId, '');
      setCreatedThreadId(thread.id);
    }
    navigateToThread(thread.id);
    return thread;
  };

  /** What the owner said yes to for the next conversation, when that began too late. It has to be chosen again. */
  const yesIsOver = (err: unknown) => {
    if (!(err instanceof ApiClientError) || err.problem !== 'switch_on_again') return;
    void services?.refresh();
    project.onNotBegun();
  };

  /** What was used in a conversation stays in it, so whoever wants the other thing goes on in a new one. */
  const goOnInNew = async (withWorkspace: boolean) => {
    try {
      await openNewThread(currentThread?.profileId ?? null, draft, withWorkspace);
      setAccessSheetOpen(false);
      pushToast(withWorkspace ? 'A new conversation, with the workspace.' : 'A new conversation, without the workspace.');
      await refreshThreads();
    } catch (err) {
      pushToast(whatHappened(err));
    }
  };

  /** Brings files to the Mac, for the message that is sent next. One that was brought before is not brought again. */
  const giveFiles = async (threadId: string, files: readonly ForWorkspace[]): Promise<GivenFile[]> => {
    const given: GivenFile[] = [];
    for (const file of files) {
      if (!(file instanceof File)) {
        given.push(file);
        continue;
      }
      const before = givenRef.current.get(file);
      if (before?.threadId === threadId) {
        given.push(before.file);
        continue;
      }
      const now = await machinesApi.give(threadId, file);
      givenRef.current.set(file, { threadId, file: now.file });
      given.push(now.file);
      if (now.notice) pushToast(now.notice, { durationMs: 6000 });
    }
    return given;
  };
  const takeFileBack = (file: ForWorkspace) => {
    const before = file instanceof File ? givenRef.current.get(file) : draftThreadId && { threadId: draftThreadId, file };
    if (file instanceof File) givenRef.current.delete(file);
    // One that is never sent goes away by itself as well.
    if (before) void machinesApi.takeBack(before.threadId, before.file.id).catch(() => {});
  };

  const handleCreateThread = async (profileId: string | null) => {
    try {
      await openNewThread(profileId);
      await refreshThreads();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not start a conversation. Try again.');
      yesIsOver(err);
    }
  };

  /** Puts back a message that could not be sent, together with what was typed since. */
  const keepUnsentText = (threadId: string | null, text: string) => {
    const saved = readDraft(threadId);
    const next = !saved.trim() || saved === text ? text : `${text}\n\n${saved}`;
    writeDraft(threadId, next);
    if (draftThreadIdRef.current === threadId) setDraft(next);
  };

  /** The message with everything that is chosen for it in the message box. */
  const startInputFor = (prompt: string, pictures: AttachmentInput[]): StartRunInput => {
    const attachments = pictures.length > 0 ? pictures : undefined;
    if (intent === 'auto') return { prompt, routing: 'auto', quality, attachments };
    if (intent === 'team') {
      const readyAgents = picksTeam ? chosenAgents : listReadyProviders(providers);
      const members = teamNow || readyAgents.length === 0 ? selectedAgents : readyAgents;
      return {
        prompt,
        routing: 'manual',
        mode: 'collaborate',
        // Nobody may be chosen yet where only the owner takes an AI into a team. A name in the message is enough then.
        selectedAgents: members.length === 0 && mentionOverride ? mentionOverride : members,
        quality,
        attachments,
      };
    }
    if (intent === 'single') {
      return {
        prompt,
        routing: 'manual',
        mode: 'parallel',
        selectedAgents: (teamNow ? selectedAgents : chosenAgents).slice(0, 1),
        quality,
        attachments,
      };
    }
    return {
      prompt,
      routing: 'manual',
      // With a team the Mac hears of everybody, and says who is missing.
      selectedAgents: teamNow && !mentionOverride && mode !== 'relay' ? selectedAgents : nextAgents,
      mode,
      quality,
      councilConfig: mode === 'council' ? councilConfig : undefined,
      relayConfig:
        mode === 'relay'
          ? relayConfig.map((step, i) => ({ ...step, role: step.role.trim() || `Step ${i + 1}` }))
          : undefined,
      attachments,
    };
  };

  /** Fills the message box with a text and what was chosen for it, to be changed and sent. */
  const putIntoBox = (text: string, chosen: BoxChoices | null, boxFiles: BoxFile[], given: GivenFile[] = []) => {
    if (chosen) {
      agentSelectionLockedRef.current = true;
      const team = chosen.team ?? null;
      const agents = team || showsAgentPicker(chosen.intent) ? chosen.agents : selectedAgents;
      const { webAccess } = chosen;
      const folderGone = access !== null && !access.projects.some((p) => p.id === chosen.workspaceId);
      const workspaceId = folderGone ? null : chosen.workspaceId;
      showLocal({
        intent: chosen.intent,
        agents,
        quality: chosen.quality,
        councilConfig: chosen.councilConfig ?? councilConfig,
        relayConfig: chosen.relayConfig ?? customRelay,
      });
      changeChoices({
        defaultMode: intentToRunMode(chosen.intent),
        defaultQuality: chosen.quality,
        ...(agents === chosen.agents ? { defaultAgents: agents } : {}),
        ...(chosen.councilConfig ? { councilConfig: chosen.councilConfig } : {}),
        ...(chosen.relayConfig ? { relayConfig: chosen.relayConfig } : {}),
        ...(webAccess !== choices.webAccess ? { webAccess } : {}),
        ...(workspaceId !== choices.workspaceId ? { workspaceId } : {}),
        ...(team || teamNow ? { team } : {}),
      });
    }
    setPutBack({ threadId: activeThreadId, text, files: boxFiles, given });
  };

  const handleChangeMessage = async (message: MessageRecord, run: RunRecord | null) => {
    const sent = pictures.filter((p) => p.messageId === message.id);
    const loaded = await loadSentFiles(sent).catch(() => {
      pushToast('The pictures and files could not be loaded. Add them again before you send it.');
      return [];
    });
    if (activeThreadIdRef.current !== message.threadId) return;
    if (workspaces.given.some(({ messageId }) => messageId === message.id)) {
      pushToast('The files you sent with it are still in the workspace.');
    }
    const { texts = [], partOf } = readExtras(run) ?? {};
    // Who did the last step of a workflow is not a choice of the owner.
    putIntoBox(message.content, run && !partOf ? choicesOfRun(run) : null, loaded);
    library.putBack(texts.flatMap(({ kind, id }) => (kind === 'skill' && id ? [id] : [])), partOf?.title);
  };

  /** Like `startInputFor`, with agents that cannot answer now but may be able to by then. */
  const laterInputFor = (text: string, pictures: AttachmentInput[]) => {
    const { prompt, ...input } = startInputFor(text, pictures);
    const four = available.filter(isBuiltIn);
    const setUp = four.length > 0 ? four : listByItself(providers);
    if (intent === 'team' && !picksTeam) input.selectedAgents = setUp;
    if (intent === 'relay' && relayConfig.length === 0) {
      input.selectedAgents = setUp;
      input.relayConfig = defaultRelaySteps(setUp);
    }
    return { ...input, content: prompt };
  };
  const limitedAgents = agentsAtLimit(laterInputFor(draft, []), providers);

  const laterRef = useRef({ signature: '', id: '' });
  const handleSendLater = async (
    text: string,
    pictures: AttachmentInput[],
    waitsFor: WaitsFor,
    files: readonly ForWorkspace[]
  ): Promise<boolean> => {
    const written = { ...laterInputFor(text, pictures), ...library.forMessage, waitsFor, agents: waitsFor === 'agents' ? limitedAgents : [] };
    const typed = draft;
    try {
      // What was just switched off must be off before the message is left with what is allowed now.
      if (savingChoicesRef.current && !(await savingChoicesRef.current)) return false;
      if (!(await library.settled())) return false;
      const threadId = draftThreadId ?? (await openNewThread(null, typed)).id;
      if (!(await tellTeam(threadId))) {
        reloadThread();
        return false;
      }
      const given = await giveFiles(threadId, files);
      // Before the message is left, because the Mac may send it at once and then says so itself.
      if (activeThreadIdRef.current === threadId) onFilesGiven(threadId, given);
      const message = { ...written, ...(given.length > 0 ? { givenFiles: given.map(({ id }) => id) } : {}) };
      // The same message left again keeps its id, so the Mac never sends it twice.
      const signature = JSON.stringify([threadId, message]);
      if (laterRef.current.signature !== signature) {
        laterRef.current = { signature, id: generateIdempotencyKey() };
      }
      const left = (await api.leaveForLater(threadId, { ...message, id: laterRef.current.id })).waiting;
      laterRef.current = { signature: '', id: '' };
      library.sent(threadId);
      if (waitsFor === 'agents' && readDraft(threadId) === typed) {
        writeDraft(threadId, '');
        if (activeThreadIdRef.current === threadId) setDraft('');
      }
      if (activeThreadIdRef.current === threadId) setWaiting(left);
      if (!draftThreadId) void refreshThreads();
      return true;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not keep your message for later. Try again.', {
        durationMs: 6000,
      });
      if (err instanceof ApiClientError && err.problem === 'gone') void library.refresh();
      yesIsOver(err);
      return false;
    }
  };

  /** Takes the waiting message away. `then` gets it as it was left. */
  const takeWaiting = async (then: (putItBack: () => void) => void) => {
    if (!waiting || !activeThreadId) return;
    try {
      const { message } = await api.takeWaiting(activeThreadId, waiting.id);
      // They are on the Mac and were never sent, so they can go with the next message.
      const given = workspaces.given.filter(({ id, messageId }) => messageId === null && message.givenFiles?.includes(id));
      if (activeThreadIdRef.current !== activeThreadId) return;
      setWaiting(null);
      then(() => {
        library.putBack(message.skills ?? []);
        putIntoBox(
          message.content,
          {
            intent: intentOfMessage(message),
            agents: message.selectedAgents ?? selectedAgents,
            quality: message.quality ?? quality,
            councilConfig: message.councilConfig && { ...councilConfig, ...message.councilConfig },
            relayConfig: message.relayConfig,
            team: message.team ?? null,
            ...choices,
          },
          (message.attachments ?? []).map(toBoxFile),
          given
        );
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not change that. Try again.');
      if (err instanceof ApiClientError && err.status === 409) reloadThread();
    }
  };

  /** One more agent answers the question of a run, next to the others. */
  const askBeside = (runId: string, agentId: ProviderId) =>
    void api
      .addAgentToRun(runId, agentId)
      .then(() => pushToast(`Asking ${agentName(agentId)}…`))
      .catch((err) =>
        pushToast(err instanceof Error ? err.message : 'Could not ask that agent. Try again.')
      );

  /** A question that was asked again. False: another conversation is open now. */
  const showRun = (raw: RunRecord): boolean => {
    const run = normalizeRunRecord(raw);
    if (activeThreadIdRef.current !== run.threadId) return false;
    setRuns((prev) =>
      prev.some((r) => r.id === run.id)
        ? prev.map((r) => (r.id === run.id ? { ...r, ...run } : r))
        : [...prev, run]
    );
    return true;
  };

  /** Tries a run again, or asks its question of one other agent. `withoutProject`: without the one in the workspace. */
  const handleAskAgain = async (runId: string, agentId?: ProviderId, withoutProject = false) => {
    try {
      if (!showRun((await api.askAgain(runId, agentId, withoutProject)).run)) return;
      pushToast(agentId ? `Asking ${agentName(agentId)}…` : 'Trying again…');
    } catch (err) {
      pushToast(
        err instanceof ApiClientError && err.actionHint
          ? `${err.message} — ${err.actionHint}`
          : err instanceof Error
            ? err.message
            : 'Could not ask again. Try once more.',
        { durationMs: 6000 }
      );
    }
  };

  const handleSend = async (prompt: string, attachments: AttachmentInput[], files: readonly ForWorkspace[] = []): Promise<boolean> => {
    if (readOnly) {
      pushToast('You are offline. You can read, but not send.');
      return false;
    }
    const { workflow } = library.chosen;
    const tooFew = workflow && castHere(workflow).problem;
    if (tooFew) {
      pushToast(tooFew);
      // Somebody may have signed in meanwhile.
      void refreshHealth();
      return false;
    }
    setSending(true);
    setFound(null);
    // Set right away: opening the new conversation already asks whether this text is on its way.
    sendingRef.current = true;
    let targetThreadId = draftThreadId;
    // The saved copy stays until the message is out. The box is free for the next thought.
    const text = draft;
    setDraft('');
    try {
      // What was just switched off must be off before the message goes out.
      const isSaved = !savingChoicesRef.current || (await savingChoicesRef.current);
      if (!isSaved || !(await library.settled())) {
        keepUnsentText(targetThreadId, text);
        return false;
      }

      if (!targetThreadId) {
        const created = await api.createThread({
          ...startingAgents(selectedAgents),
          defaultMode: mode,
          defaultQuality: quality,
          councilConfig,
          relayConfig: customRelay,
          ...newChoices,
          team: newTeam,
          ...library.forThread,
          ...newServices,
        });
        targetThreadId = created.id;
        setNewChoices({ ...NEW_CONVERSATION });
        setNewTeam(null);
        setNewMachine(null);
        showCreatedThread(created);
        writeStoredIntent(created.id, intent);
        // The text moves along, so it is still there if the message cannot be sent.
        writeDraft(created.id, text);
        writeDraft(null, '');
        sentRef.current = {
          threadId: created.id,
          prompt,
          signature: '',
          key: generateIdempotencyKey(),
          started: false,
        };
        setCreatedThreadId(created.id);
        navigateToThread(created.id);
        void refreshThreads();
      }

      if (!(await tellTeam(targetThreadId))) {
        keepUnsentText(targetThreadId, text);
        reloadThread();
        return false;
      }
      const given = await giveFiles(targetThreadId, files);
      const shownCompanies = [...new Set([...companiesAmong(nextAgents, providers), ...yesToRef.current])];
      const startInput: StartRunInput = {
        ...startInputFor(prompt, attachments),
        ...library.forMessage,
        ...(linkedViews(providers).length > 0 ? { shownCompanies } : {}),
        ...(given.length > 0 ? { givenFiles: given.map(({ id }) => id) } : {}),
      };
      setAskFirst(null);

      // The same message tried again keeps its key, so the Mac never answers it twice.
      const signature = JSON.stringify([targetThreadId, startInput, workflow?.item.id]);
      if (sentRef.current?.signature !== signature) {
        sentRef.current = {
          threadId: targetThreadId,
          prompt,
          signature,
          key: generateIdempotencyKey(),
          started: false,
        };
      }
      const sent = sentRef.current;
      const start = async () => {
        if (!workflow) return api.startRun(sent.threadId, startInput, sent.key);
        const { agents } = castHere(workflow);
        await workflowsApi.begin(sent.threadId, {
          id: sent.key,
          workflowId: workflow.item.id,
          question: prompt,
          attachments,
          agents,
        });
        return null;
      };
      const res = await start().catch(async (err: unknown) => {
        if (!(err instanceof ApiClientError) || err.code !== 'NETWORK_ERROR') throw err;
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
        return start();
      });

      sentRef.current = null;
      forgetSentText(sent);
      library.sent(sent.threadId);
      // The parts of a workflow come by themselves, one after the other.
      if (!res) return true;
      // The first events of a new conversation can be over before it is open.
      res.notices?.forEach((notice) => showNotice(sent.threadId, notice));
      // The owner may be reading another conversation by now.
      if (activeThreadIdRef.current !== sent.threadId) return true;

      onFilesGiven(sent.threadId, given.map((file) => ({ ...file, messageId: res.promptMessage.id })));
      setRuns((prev) =>
        prev.some((r) => r.id === res.run.id) ? prev : [...prev, normalizeRunRecord(res.run)]
      );
      setMessages((prev) =>
        prev.some((m) => m.id === res.promptMessage.id) ? prev : [...prev, res.promptMessage]
      );
      return true;
    } catch (err) {
      if (sentRef.current?.started) {
        library.sent(sentRef.current.threadId);
        sentRef.current = null;
        return true;
      }
      keepUnsentText(targetThreadId, text);
      if (err instanceof ApiClientError && err.code === ERROR_CODES.AI_ASK_FIRST && targetThreadId) {
        setAskFirst({ threadId: targetThreadId, way: nextQuestion.intent, words: err.message, companies: err.companies ?? [] });
        void refreshHealth();
      } else if (err instanceof ApiClientError && err.problem) {
        pushToast(err.message, { durationMs: 6000 });
        // The line above the box says what of it is not there any more.
        if (err.problem === 'gone') void library.refresh();
        yesIsOver(err);
      } else if (err instanceof ApiClientError && err.status === 404 && targetThreadId) {
        handleThreadGone(targetThreadId);
      } else if (files.length > 0 && err instanceof ApiClientError && err.status === 409 && err.code !== ERROR_CODES.RUN_CONFLICT) {
        // The Mac keeps files that were never sent only for a while.
        files.forEach((file) => file instanceof File && givenRef.current.delete(file));
        const canBeBrought = files.every((file) => file instanceof File);
        pushToast(`One of the files was not on your Mac any more. ${canBeBrought ? 'Send again to bring it along.' : 'Take it out and add it again.'}`, { durationMs: 6000 });
      } else if (err instanceof ApiClientError && err.status === 409 && targetThreadId) {
        pushToast('An answer is already being written here. Send this when it is done.');
        if (activeThreadIdRef.current === targetThreadId) reloadThread();
      } else if (err instanceof ApiClientError) {
        pushToast(err.actionHint ? `${err.message} — ${err.actionHint}` : err.message, {
          durationMs: 6000,
        });
        // Often no agent was ready after all. The dots next to their names should say so too.
        if (err.status !== 0) void refreshHealth();
      } else {
        pushToast('Could not send your message. Try again.');
      }
      return false;
    } finally {
      yesToRef.current = [];
      setSending(false);
    }
  };

  const handleSteer = async (text: string): Promise<boolean> => {
    if (!noteRun) {
      if (workflowAtWork) pushToast('The first step begins in a moment. Send your note then.');
      return false;
    }
    try {
      const { appliedTo } = await api.interjectRun(noteRun.id, text);
      pushToast(
        hasLaterStep(noteRun)
          ? 'Your note counts from the next step.'
          : appliedTo === 'next_round'
            ? 'Note saved. The agents see it with your next message.'
            : 'Note added. The agents see it in the next step.'
      );
      return true;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not send your note. Try again.');
      return false;
    }
  };

  const handleStopRun = async () => {
    if (!atWork) return;
    try {
      if (activeRun) await api.stopRun(activeRun.id);
      else await workflowsApi.act(workflowAtWork!.id, { do: 'stop' });
      pushToast('Stopping…');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not stop it. Try again.');
    }
  };

  const handleHoldPlan = async (runId: string, asked: boolean) => {
    try {
      await api.holdPlan(runId);
      setPlanWait((prev) => (prev?.runId === runId ? { ...prev, deadlineMs: null } : prev));
    } catch (err) {
      // The clock is still there to see, and typing on tries again.
      if (!asked) return;
      pushToast(err instanceof Error ? err.message : 'Could not do that. Try again.');
      if (err instanceof ApiClientError && err.status === 409) reloadThread();
    }
  };

  const handleDecidePlan = async (runId: string, decision: PlanDecision): Promise<boolean> => {
    try {
      await api.decidePlan(runId, decision);
      return true;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not send your answer. Try again.');
      // The plan may have been answered elsewhere, or the time was up.
      if (err instanceof ApiClientError && err.status === 409) reloadThread();
      return false;
    }
  };

  const handleEscalateToTeam = async (runId: string) => {
    if (escalateLockRef.current) return;
    escalateLockRef.current = true;
    setEscalatingRunId(runId);
    try {
      const res = await api.escalateToTeam(runId);
      if (activeThreadIdRef.current === res.run.threadId) {
        setRuns((prev) =>
          prev.some((r) => r.id === res.run.id) ? prev : [...prev, normalizeRunRecord(res.run)]
        );
      }
      pushToast('The whole team is working on it now.');
    } catch (err) {
      if (err instanceof ApiClientError) {
        pushToast(err.actionHint ? `${err.message} — ${err.actionHint}` : err.message, {
          durationMs: 6000,
        });
      } else {
        pushToast(err instanceof Error ? err.message : 'Could not ask the team. Try again.');
      }
    } finally {
      escalateLockRef.current = false;
      setEscalatingRunId(null);
    }
  };

  const deleteNow = useCallback(
    (threadId: string, leaving = false) => {
      window.clearTimeout(pendingDeleteTimers.current.get(threadId));
      pendingDeleteTimers.current.delete(threadId);
      // The page may be gone before the answer comes.
      if (leaving) void removeCachedThreadSnapshot(threadId);
      void api
        .deleteThread(threadId, leaving)
        .catch((err: unknown) => {
          if (!(err instanceof ApiClientError && err.status === 404)) throw err;
        })
        .then(() => {
          // What waited for a yes in it is gone as well.
          reloadMemorySoon();
          return removeCachedThreadSnapshot(threadId);
        })
        .catch(() => {
          deletedIdsRef.current.delete(threadId);
          void refreshThreads();
        });
    },
    [refreshThreads, reloadMemorySoon]
  );

  // The page may never come back to a timer once it is hidden.
  useEffect(() => {
    const finish = (e: Event) => {
      if (e.type !== 'pagehide' && document.visibilityState !== 'hidden') return;
      for (const id of [...pendingDeleteTimers.current.keys()]) deleteNow(id, true);
    };
    window.addEventListener('pagehide', finish);
    document.addEventListener('visibilitychange', finish);
    return () => {
      window.removeEventListener('pagehide', finish);
      document.removeEventListener('visibilitychange', finish);
    };
  }, [deleteNow]);

  const openFound = (threadId: string, hit: SearchHit | null, terms: string[]) => {
    navigateToThread(threadId);
    if (hit) setFound({ threadId, messageId: hit.messageId, terms });
  };

  const changeThread = async (
    threadId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean }
  ): Promise<boolean> => {
    try {
      showThread(await api.updateThread(threadId, patch));
      void refreshThreads();
      return true;
    } catch {
      pushToast('Could not save that. Nothing was changed.');
      return false;
    }
  };

  const handleArchiveThread = async ({ id, title, archived }: ThreadRecord) => {
    if (archived) {
      if (await changeThread(id, { archived: false })) pushToast('It is back in the list.');
      return;
    }
    const isWorking =
      isRunActive(threads.find((t) => t.id === id)?.activeRunStatus) ||
      (atWork && id === activeThreadId);
    if (isWorking) {
      pushToast('Agents are still at work here. Archive it when they are done.');
      return;
    }
    if (!(await changeThread(id, { archived: true }))) return;
    if (activeThreadIdRef.current === id) navigateToThread(null);
    pushToast(`Archived "${title || 'Untitled conversation'}"`, {
      durationMs: 5000,
      actionLabel: 'Undo',
      onAction: () => void changeThread(id, { archived: false }),
    });
  };

  const handleSaveAsFile = async ({ id, title }: ThreadRecord) => {
    try {
      if (await saveConversation(id, title)) pushToast('Saved in your downloads');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not save it. Try again.');
    }
  };

  const handleDeleteThreadWithUndo = (thread: ThreadRecord) => {
    /** Not there when it is archived. */
    const listed = threads.find((t) => t.id === thread.id);
    // Remove optimistically for 5s Undo window before committing DELETE
    deletedIdsRef.current.add(thread.id);
    setThreads((prev) => prev.filter((t) => t.id !== thread.id));
    if (activeThreadId === thread.id) {
      navigateToThread(null);
    }

    const timer = window.setTimeout(() => deleteNow(thread.id), 5000);
    pendingDeleteTimers.current.set(thread.id, timer);

    const andMore = workspaces.overview?.machines.some(({ threadId }) => threadId === thread.id) ? ', with its workspace' : '';
    pushToast(`Deleted "${thread.title || 'Untitled conversation'}"${andMore}`, {
      durationMs: 5000,
      actionLabel: 'Undo',
      onAction: () => {
        const t = pendingDeleteTimers.current.get(thread.id);
        if (t === undefined) {
          pushToast('Too late, it is already deleted.');
          return;
        }
        window.clearTimeout(t);
        pendingDeleteTimers.current.delete(thread.id);
        deletedIdsRef.current.delete(thread.id);
        setThreads((prev) =>
          listed && !prev.some((t) => t.id === listed.id) ? [listed, ...prev] : [...prev]
        );
        pushToast('It is back.');
      },
    });
  };

  const handleSaveBrief = async (briefMd: string): Promise<boolean> => {
    if (!activeThreadId) return false;
    setBriefSaving(true);
    try {
      const prev = activeThread?.briefMd ?? '';
      const res = await api.updateBrief(activeThreadId, briefMd);
      setPreviousBrief({ threadId: activeThreadId, briefMd: prev });
      showThread(res.thread);
      pushToast('Room Brief saved');
      return true;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not save the brief. Try again.');
      return false;
    } finally {
      setBriefSaving(false);
    }
  };

  const offerBriefUndo = (threadId: string, before: string) => {
    setPreviousBrief({ threadId, briefMd: before });
    pushToast('Added to the Room Brief', {
      durationMs: 6000,
      actionLabel: 'Undo',
      onAction: () => {
        void api
          .updateBrief(threadId, before)
          .then((r) => {
            showThread(r.thread);
            setPreviousBrief(null);
            pushToast('Taken out again');
          })
          .catch(() => pushToast('Could not take it out again. Open the Room Brief to change it.'));
      },
    });
  };

  const handleApplyBriefPatch = async (briefPatch: string) => {
    if (!activeThreadId) return;
    const prev = activeThread?.briefMd ?? '';
    if (briefHas(prev, briefPatch)) {
      pushToast('The Room Brief already says this.');
      return;
    }
    const merged = prev.trim()
      ? `${prev.trim()}\n\n${briefPatch.trim()}`
      : briefPatch.trim();
    if (merged.length > MAX_BRIEF_CHARS) {
      pushToast('The Room Brief is full, so nothing was added. Shorten it first.', {
        durationMs: 8000,
        actionLabel: 'Open',
        onAction: () => setBriefSheetOpen(true),
      });
      return;
    }
    try {
      const res = await api.updateBrief(activeThreadId, merged);
      showThread(res.thread);
      offerBriefUndo(activeThreadId, prev);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not add that. Try again.');
    }
  };

  const handleResolveDecision = async (
    messageId: string,
    option: DecisionOption
  ): Promise<DecisionProblem | null> => {
    try {
      const { message, action, briefMd, previousBriefMd } = await api.resolveDecision(messageId, option.id);
      setMessages((prev) => prev.map((m) => (m.id === messageId ? message : m)));
      if (briefMd !== undefined) {
        setActiveThread((prev) => (prev?.id === message.threadId ? { ...prev, briefMd } : prev));
        if (briefMd === previousBriefMd) pushToast('The Room Brief already says this.');
        else offerBriefUndo(message.threadId, previousBriefMd ?? '');
      } else {
        pushToast(action === 'another_round' ? 'One more round has started' : 'Sent to the agents');
      }
      return null;
    } catch (err) {
      // Somebody chose on another device, or an answer is being written: show what is going on.
      if (err instanceof ApiClientError && err.status === 409) reloadThread();
      return decisionProblem(err, option, () => setBriefSheetOpen(true));
    }
  };

  const handleSignOut = async () => {
    setSettingsOpen(false);
    setAuthLoading(true);
    // What is saved on this device goes in any case. What the Mac did not hear is told to it later.
    const heard = await signOut().then(() => true, () => false);
    // The app itself has to open without the Mac until then, or nobody would tell it.
    await (heard ? clearOfflineCache() : clearCachedConversations());
    clearAllDrafts();
    setDraft('');
    setAuthStatus({ authenticated: false, offlineCache: false, noAnswer: !heard });
    if (!heard) setConnectionState(navigator.onLine ? 'unreachable' : 'offline');
    setAuthLoading(false);
    setServingOfflineCache(false);
    setThreads([]);
    setActiveThread(null);
    setRuns([]);
    setRounds([]);
    setMessages([]);
    setPictures([]);
    setWorkItems([]);
    setTeamQuestions([]);
    setAccess(null);
    setUsage(null);
    setNewChoices({ ...NEW_CONVERSATION });
    setNewTeam(null);
    setNewMachine(null);
    pushToast('Signed out. Your conversations were removed from this device.');
  };

  if (authLoading) {
    return (
      <main className="pairing-screen">
        <div className="pairing-head">
          <img
            src="/icons/icon.svg"
            alt="AI-Collab"
            className="empty-state-logo"
            width={64}
            height={64}
          />
          <p className="option-card-desc">Connecting to your Mac…</p>
        </div>
      </main>
    );
  }

  if (authStatus?.noAnswer) {
    return (
      <NoConnectionView
        offline={connectionState === 'offline'}
        signedOut={signOutWaits()}
        onRetry={() => void checkAuthAndBootstrap()}
      />
    );
  }

  if (!canViewApp) {
    return (
      <PairingView
        accessEnded={authStatus?.accessEnded ?? null}
        pairingInProgress={pairingInProgress}
        initialError={pairingError}
        accessDenied={authAccessError}
        onRetryAccess={() => {
          void checkAuthAndBootstrap();
        }}
        onPaired={() => {
          forgetSignOut();
          justPairedRef.current = true;
          setPairingError(null);
          setAuthAccessError(null);
          void checkAuthAndBootstrap();
        }}
      />
    );
  }

  const online = connectionState === 'connected' || connectionState === 'reconnecting';

  const canDecideChanges = online && canUseLiveSession && !servingOfflineCache && !gone;
  const openSet = changes.sets.find((set) => set.id === changesOpen?.setId) ?? null;
  /** The page of an AI can be opened from these, and whoever leaves it for something else leaves them as well. */
  const closeAroundAis = () => {
    aisSheet.close();
    librarySheet.close();
    setWorkOpen(false);
    setAccessSheetOpen(false);
    setSettingsOpen(false);
    closeDrawer();
  };
  /** Something from the library: a scheduled task is set up, everything else is for the message box. */
  const startWith = (entry: LibraryEntry) => {
    librarySheet.close();
    if (entry.item.kind === 'schedule') {
      setEditedSchedule({ entry });
      return;
    }
    library.choose(entry);
    setFocusCount((n) => n + 1);
  };

  const isOn = (wish: Wish): boolean => {
    if (wish === 'web') return choices.webAccess;
    if (wish === 'folder') return chosenProject !== null;
    return services?.isOn(wish.slice('connection:'.length)) ?? false;
  };
  const switchOn = async (wish: Wish) => {
    if (wish === 'web') changeChoices({ webAccess: true });
    else if (wish === 'folder') setAccessSheetOpen(true);
    else if (await services?.canBeOn(wish.slice('connection:'.length))) setAccessSheetOpen(true);
    else librarySheet.show('connections');
  };

  const handleWorkflowAct = async (id: string, what: WorkflowAct) => {
    try {
      await workflowsApi.act(id, what);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not change that. Try again.', { durationMs: 6000 });
    }
  };

  /** What stands behind the tab "Connections". */
  const connections = services && (
    <ConnectionsPane connections={services} tasks={schedules.overview?.tasks} onToast={pushToast} onLowered={() => void schedules.refresh()} isForYes={librarySheet.isForYes} />
  );

  const openChanges = (setId: string) => {
    const set = changes.sets.find((s) => s.id === setId);
    const only = set?.files.length === 1 && set.status === 'open' ? set.files[0]! : null;
    setChangesOpen({ setId, path: only && isWaiting(only) ? only.path : null });
    // The folder may have been opened or closed on the Mac meanwhile, which nobody reports.
    void reloadChanges();
  };
  /** Closes the changes and goes on in the message box, after what is typed there already. */
  const writeAboutChange = (text: string) => {
    closeChanges();
    handleDraftChange(draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text);
    window.setTimeout(() => {
      const box = document.querySelector<HTMLTextAreaElement>('.composer-textarea');
      box?.focus();
      box?.setSelectionRange(box.value.length, box.value.length);
    }, 0);
  };
  /** What the answers of this conversation say about the workspace, and the pages about all of them. */
  const lastAnswers = lastRun && !isRunActive(lastRun.status) ? messages.filter((m) => m.runId === lastRun.id && m.agentId).map(({ id }) => id).reverse() : [];
  const workspaceHere: WorkspaceHereState = {
    ...workspaces,
    online: canUseLiveSession && online,
    switched: machineHere,
    tryAfter: lastAnswers[0] ?? null,
    lastAnswers,
    triesAgain: workspaces.news?.project ? findStopped(runs, messages) : null,
    project,
    access,
    providers,
    ready: listReadyProviders(providers),
    onOpen: (id) => {
      closeAroundAis();
      if (id) aisSheet.showMachine(id);
      else aisSheet.showMachines();
    },
    onExpand: setFullscreenItem,
    onPutInBox: (text) => {
      keepUnsentText(draftThreadId, text);
      setFocusCount((n) => n + 1);
    },
    onSay: (text) => {
      if (draft.trim()) {
        // What stands there would otherwise be sent, or lost.
        keepUnsentText(draftThreadId, text);
        setFocusCount((n) => n + 1);
      } else void handleSend(text, []);
    },
    onGoOnWithout: async (runId) => {
      try {
        const { ok } = await machinesApi.goOnWithout(runId);
        if (ok) setRuns((prev) => prev.map((run) => (run.id === runId ? withoutWorkspace(run) : run)));
        return null;
      } catch (err) {
        return whatHappened(err);
      }
    },
    onGoBack: async (machineId, to) => {
      const went = await workspaces.goBack(machineId, to);
      if (typeof went !== 'string' && went.run) showRun(went.run);
      return went;
    },
    onAskWithoutProject: (runId) => handleAskAgain(runId, undefined, true),
    onOpenAis: () => aisSheet.show(),
    onThread: (thread) => {
      showThread(thread);
      void refreshThreads();
    },
    onToast: pushToast,
  };
  const retryConnection = () => {
    if (readOnly) {
      void checkAuthAndBootstrap(true);
      return;
    }
    if (activeThreadId) reloadThread();
    void refreshThreads();
  };

  const showSwUpdateToast = Boolean((waitingSw || shellUpdateAvailable) && !atWork);

  /** What was said while the workspace got ready stays below the answer, so nothing has to lie on the screen for it. */
  const standsAtAnswer = (notice: string) =>
    messages.some(({ id, runId, agentId, status }) =>
      status !== 'streaming' && agentId !== null &&
      (workspaces.answers[id]?.project?.notes.includes(notice) || inWorkspace.without.get(runId ?? '')?.[agentId] === notice));
  const notifications = (
    <div className="toast-stack" role="region" aria-live="polite" aria-label="Notifications">
      {showSwUpdateToast && (
        <div className="toast-item">
          <span>There is a new version</span>
          <button
            type="button"
            className="toast-action-btn"
            onClick={() => {
              updateWantedRef.current = true;
              if (waitingSw) {
                waitingSw.postMessage({ type: 'SKIP_WAITING' });
                return;
              }
              window.location.reload();
            }}
          >
            Reload
          </button>
        </div>
      )}
      {notices.filter((message) => !standsAtAnswer(message)).map((message) => (
        <div key={message} className="toast-item">
          <span>
            <WithCode text={message} />
          </span>
        </div>
      ))}
      {toasts.map((t) => (
        <div key={t.id} className="toast-item">
          <span>
            <WithCode text={t.message} />
          </span>
          {t.actionLabel && t.onAction && (
            <button
              type="button"
              className="toast-action-btn"
              onClick={() => {
                t.onAction?.();
                setToasts((prev) => prev.filter((item) => item.id !== t.id));
              }}
            >
              {t.actionLabel}
            </button>
          )}
        </div>
      ))}
    </div>
  );

  const app = (
    <div className="app-shell">
      <ThreadDrawer
        open={drawerOpen}
        threads={threads}
        activeThreadId={activeThreadId}
        saved={savedThreads}
        profiles={profiles}
        providers={providers}
        onClose={closeDrawer}
        onSelectThread={(id) => navigateToThread(id)}
        onCreateThread={(profileId) => void handleCreateThread(profileId)}
        online={online && !readOnly}
        isDeleted={(id) => deletedIdsRef.current.has(id)}
        onPinThread={(t) => void changeThread(t.id, { pinned: !t.pinned })}
        onArchiveThread={(t) => void handleArchiveThread(t)}
        onDeleteThread={handleDeleteThreadWithUndo}
        onOpenFound={openFound}
        onOpenAis={() => aisSheet.show()}
        onOpenLibrary={library.entries.length > 0 ? () => librarySheet.show() : undefined}
      />

      {/* Stands before the message box, which may take the focus once the closing sheet has given it back. */}
      <LibrarySheet
        sheet={librarySheet}
        library={library}
        providers={providers}
        usage={usage}
        connected={services?.overview}
        tasks={
          <TaskList
            overview={schedules.overview}
            onAnswer={schedules.put}
            onRefresh={() => void schedules.refresh()}
            onOpen={(task) => setEditedSchedule({ task })}
            onToast={pushToast}
          />
        }
        onUse={startWith}
        onPutInBox={(text) => {
          librarySheet.close();
          keepUnsentText(draftThreadId, text);
          setFocusCount((n) => n + 1);
        }}
        onNewSchedule={() => {
          librarySheet.close();
          setEditedSchedule({});
        }}
        onTeams={() => {
          librarySheet.close();
          teamsSheet.show();
        }}
        onToast={pushToast}
        connections={connections}
      />

      <div className="main-pane">
        <TopBar
          title={currentThread?.title || 'AI-Collab'}
          hasBrief={Boolean(activeThread?.briefMd?.trim())}
          connectionState={connectionState}
          agentsWorking={online ? countWorking(messages) : 0}
          workElsewhere={online ? workElsewhere : null}
          onOpenDrawer={() => setDrawerOpen(true)}
          onOpenMenu={currentThread ? () => setMenuOpen(true) : undefined}
          onOpenBrief={() => {
            if (!activeThreadId) {
              pushToast('Ask something first. The brief belongs to a conversation.');
              return;
            }
            setBriefSheetOpen(true);
          }}
          onOpenWork={() => setWorkOpen(true)}
          onOpenPhoneQr={() => {
            setSettingsTab('devices');
            setSettingsOpen(true);
          }}
          onOpenSettings={() => {
            setSettingsTab('general');
            setSettingsOpen(true);
          }}
        />

        {/* Distinct Offline vs Mac Unreachable Banner */}
        {connectionState === 'offline' && (
          <div className="status-banner danger" role="status">
            <span>
              No internet connection.
              {servingOfflineCache && ' You see what was saved on this device.'}
            </span>
            <button type="button" className="pill-btn" onClick={retryConnection}>
              Retry
            </button>
          </div>
        )}
        {connectionState === 'unreachable' && (
          <div className="status-banner warning" role="status">
            <span>
              Your Mac cannot be reached. It may be asleep, or Tailscale is off.
              {(servingOfflineCache || authStatus?.offlineCache) &&
                ' You see what was saved on this device.'}
            </span>
            <button type="button" className="pill-btn" onClick={retryConnection}>
              Retry
            </button>
          </div>
        )}

        <Feed
          load={threadLoad}
          onReload={() => {
            if (!activeThreadId) return;
            setThreadLoad('loading');
            reloadThread();
          }}
          runs={runs}
          rounds={rounds}
          messages={readableMessages}
          answerNotes={answerNotes}
          workItems={workItems}
          pictures={pictures}
          teamQuestions={teamQuestions}
          changeSets={changes.sets}
          toolCalls={toolCalls.calls}
          onAnswerCall={toolCalls.answer}
          onSetUpYes={librarySheet.showYes}
          changesOnline={canDecideChanges}
          onOpenChanges={openChanges}
          onUndoChanges={async (setId) => {
            const done = await changes.undo(setId);
            if ('problem' in done) return done.problem;
            return null;
          }}
          onRecoverChanges={async (setId) => {
            const done = await changes.recover(setId);
            return 'problem' in done ? done.problem : null;
          }}
          providers={providers}
          escalatingRunId={escalatingRunId}
          planWait={planWait}
          found={found?.threadId === activeThreadId ? found : null}
          briefMd={activeThread?.briefMd}
          onDecidePlan={handleDecidePlan}
          onHoldPlan={handleHoldPlan}
          onSendNote={handleSteer}
          onPutInBox={(text) => keepUnsentText(draftThreadId, text)}
          onStopRun={() => void handleStopRun()}
          teams={savedTeams.teams}
          chosenTeamId={teamNow?.id ?? null}
          access={access}
          onChooseTeam={toggleTeam}
          onOpenTeams={() => teamsSheet.show()}
          entries={library.entries}
          onUseEntry={startWith}
          onOpenLibrary={() => librarySheet.show()}
          onOtherWays={() => setModeSheetOpen(true)}
          news={schedules.news}
          onOpenNews={({ threadId, taskId, state }) => {
            if (threadId && state === 'ready') return navigateToThread(threadId);
            const task = schedules.overview?.tasks.find(({ id }) => id === taskId);
            if (task) setEditedSchedule({ task });
          }}
          onDismissNews={schedules.dismissNews}
          workflows={extras.workflows}
          task={extras.task}
          onWorkflowAct={handleWorkflowAct}
          onRepeat={(message, hasFiles, chosen, connections) => setEditedSchedule({ question: message.content, hasFiles, chosen, connections })}
          onDifferent={(said) => extras.task && setEditedWish({ task: extras.task, said })}
          onApplyPreset={(nextIntent, nextAgents) => {
            if (teamNow) changeChoices({ team: null });
            leaveWorkflow();
            agentSelectionLockedRef.current = true;
            applyIntent(nextIntent);
            setSelectedAgents(nextAgents);
            void persistThreadDefaults({
              defaultMode: intentToRunMode(nextIntent),
              defaultAgents: nextAgents,
            });
          }}
          onExpand={setFullscreenItem}
          onProceedRun={(runId) =>
            void api
              .proceedRun(runId)
              .then(() => pushToast('Going on with the drafts that are done.'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not go on. Try again.')
              )
          }
          onAddCouncilRound={(runId) =>
            void api
              .addCouncilRound(runId)
              .then(() => pushToast('Starting one more round…'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not start a round. Try again.')
              )
          }
          onSynthesizeRun={(runId) =>
            void api
              .synthesizeRun(runId)
              .then(() => pushToast('Writing the final answer…'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not start that. Try again.')
              )
          }
          onPromoteToCouncil={(runId) =>
            void api
              .promoteToCouncil(runId, { councilConfig })
              .then(() => pushToast('The agents now check each other’s answers.'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not start that. Try again.')
              )
          }
          onAddAgentToRun={askBeside}
          onEscalateToTeam={(runId) => void handleEscalateToTeam(runId)}
          onTryAgain={(runId) => handleAskAgain(runId)}
          onChangeMessage={(message, run) => void handleChangeMessage(message, run)}
          onAskOther={(runId, agentId, how) =>
            how === 'beside' ? askBeside(runId, agentId) : void handleAskAgain(runId, agentId)
          }
          onResumeRelay={(runId, action) =>
            void api
              .resumeRelay(runId, action)
              .then(() =>
                pushToast(action === 'retry' ? 'Trying the step again…' : 'Going on without this step…')
              )
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not go on. Try again.')
              )
          }
          onRetryMessage={(msgId, viaApi) =>
            void api
              .retryMessage(msgId, viaApi ? { transportOverride: 'api' } : undefined)
              .then(() => pushToast(viaApi ? 'Trying again with the paid API…' : 'Trying again…'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not try again.')
              )
          }
          onCancelAgent={(runId, agentId) =>
            void api
              .stopRun(runId, agentId)
              .then(() => pushToast(`Stopped ${agentName(agentId)}`))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not stop it. Try again.')
              )
          }
          onToggleStar={(msgId, starred) => {
            setMessages((prev) =>
              prev.map((m) => (m.id === msgId ? { ...m, starred } : m))
            );
            void api
              .starMessage(msgId, starred)
              .then(() => {
                if (starred) pushToast('From now on the agents prefer this answer to the others.');
              })
              .catch(() => {
                setMessages((prev) =>
                  prev.map((m) => (m.id === msgId ? { ...m, starred: !starred } : m))
                );
                pushToast('Could not save that. Nothing was changed.');
              });
          }}
          onResolveDecision={handleResolveDecision}
          onApplyBrief={(patch) => void handleApplyBriefPatch(patch)}
          onToast={(msg) => pushToast(msg)}
        />

        {/* Thumb-Zone Bottom Dock */}
        <section ref={dockRef} className="bottom-dock" aria-label="Write a message">
          <div className="dock-inner">
            <QuestionBar
              threads={threads}
              activeThreadId={activeThreadId}
              calls={toolCalls.calls}
              onOpenThread={navigateToThread}
            />
            {waiting && (
              <WaitingLine
                waiting={waiting}
                providers={providers}
                readOnly={readOnly}
                onChange={() => takeWaiting((putItBack) => putItBack())}
                onCancel={() =>
                  takeWaiting((putItBack) =>
                    pushToast('Your message was cancelled.', {
                      actionLabel: 'Put it back',
                      onAction: putItBack,
                      durationMs: 6000,
                    })
                  )
                }
              />
            )}
            {extras.task && !gone && (
              <TaskLine
                task={extras.task}
                onChange={() => extras.task && setEditedSchedule({ task: extras.task })}
                onToast={pushToast}
              />
            )}
            {projectHere && !gone && !readOnly && (
              <ProjectOnMac
                key={draftThreadId}
                here={projectHere}
                online={canDecideChanges}
                onChange={project.change}
                onMore={() => setAccessSheetOpen(true)}
              />
            )}
            <ChosenLine
              entries={library.entries}
              chosen={library.chosen}
              cast={nextWorkflow ? nextWorkflow.cast : null}
              ready={nextWorkflow ? nextWorkflow.agents : []}
              problem={nextWorkflow?.problem}
              agents={nextAgents}
              has={isOn}
              onSwitchOn={(wish) => void switchOn(wish)}
              onAbout={librarySheet.showAbout}
              onKeep={library.keep}
              onTakeOff={library.takeOff}
            />
            {teamNow && !nextWorkflow && !atWork && (
              <TeamNote
                name={teamNow.name}
                changed={teamChanged}
                deleted={teamDeleted}
                absent={teamAbsent}
                onChangeBack={() => applyTeam(teamNow)}
              />
            )}
            {(showsAgentPicker(intent) || (intent === 'team' && picksTeam)) && !nextWorkflow && !atWork && (
              <AgentPickerBar
                selectedAgents={chosenAgents}
                providers={providers}
                mentionOverride={mentionOverride}
                usage={usage}
                singleSelect={intent === 'single'}
                onToggleAgent={handleToggleAgent}
              />
            )}

            {!nextWorkflow && !atWork && (mentionOverride || intent === 'single') && (
              <AskInstead
                asked={nextAgents}
                providers={providers}
                onAsk={(agent) => {
                  if (!mentionOverride) handleToggleAgent(agent);
                  else handleDraftChange(mentionInstead(draft, calledName(agent, providers), mentionsHere(providers)));
                }}
                onReconnect={handleReconnectProvider}
              />
            )}

            {!atWork && !readOnly && (
              <BeforeSending
                stop={whyNobodyAsked(nextAgents, providers) && (mentionOverride || intent === 'single') ? null : stop}
                question={
                  asksNow && {
                    words: asksNow.words,
                    where: sayPlace(asksNow.companies, providers),
                    yes: `Ask ${nameAgents(asksNow.companies)}`,
                  }
                }
                onChoose={(agent) => {
                  applyIntent('single');
                  setSelectedAgents([agent]);
                  void persistThreadDefaults({ defaultAgents: [agent], defaultMode: 'parallel' });
                }}
                onYes={() => {
                  yesToRef.current = asksNow?.companies ?? [];
                  setAskFirst(null);
                  setSendCount((n) => n + 1);
                }}
                onNo={() => setAskFirst(null)}
              />
            )}

            {gone && (
              <div className="attachment-warning" role="status">
                This conversation was deleted on another device or in another window. You can read it
                here until you leave it. What you send now starts a new conversation.
              </div>
            )}

            <Composer
              threadId={activeThreadId}
              createdThreadId={createdThreadId}
              goneThreadId={goneThreadId}
              draft={draft}
              putBack={putBack}
              onPutBackDone={() => setPutBack(null)}
              intent={nextWorkflow ? 'auto' : intent}
              hasWorkflow={nextWorkflow !== null}
              teamName={teamNow?.name}
              question={library.question}
              focusCount={focusCount}
              sendCount={sendCount}
              obstacle={stop?.words}
              note={atWork || readOnly || stop || asksNow ? null : sayBefore(nextQuestion, providers)}
              quality={quality}
              selectedAgents={nextAgents}
              providers={providers}
              activeRun={readOnly ? null : noteRun}
              isBetweenSteps={!readOnly && !activeRun && atWork}
              sending={sending}
              readOnly={readOnly}
              accessControl={
                <AccessChip
                  choices={choices}
                  project={chosenProject}
                  services={hasWorkspace ? [] : services?.namesOn}
                  hasWorkspace={hasWorkspace}
                  inWorkspace={projectHere && projectHere.state !== 'out' ? projectHere.name : undefined}
                  ineffective={accessIneffective}
                  loading={choicesLoading}
                  onOpen={() => setAccessSheetOpen(true)}
                />
              }
              onDraftChange={handleDraftChange}
              onOpenModeSheet={() => setModeSheetOpen(true)}
              workspace={choicesLoading && !readOnly ? 'loading' : hasWorkspace ? (goesInWorkspace ? 'goes_in' : 'not_asked') : 'off'}
              onSend={handleSend}
              onTakeBack={takeFileBack}
              onSteer={handleSteer}
              agentsAtLimit={limitedAgents}
              onSendLater={waiting || nextWorkflow ? undefined : handleSendLater}
              onStopRun={() => void handleStopRun()}
              onReconnectProvider={handleReconnectProvider}
              onToast={pushToast}
            />
          </div>
        </section>
      </div>

      {/* Native <dialog> Modals */}
      <ModeSheet
        open={modeSheetOpen}
        intent={intent}
        quality={quality}
        selectedAgents={chosenAgents}
        providers={providers}
        councilConfig={councilConfig}
        relayConfig={relayConfig}
        planCheck={choices.planCheck}
        usage={usage}
        onChangePlanCheck={(planCheck: PlanCheck) => changeChoices({ planCheck })}
        teams={
          <MyTeams
            teams={savedTeams.teams}
            chosenId={teamNow?.id ?? null}
            access={access}
            limit={3}
            onChoose={(team) => {
              applyTeam(team);
              setModeSheetOpen(false);
            }}
            onOpenAll={() => {
              setModeSheetOpen(false);
              teamsSheet.show();
            }}
          >
            {teamNow && (
              <TeamStatus
                team={teamNow}
                saved={savedTeams.teams.find((team) => team.id === teamNow.id) ?? null}
                deleted={teamDeleted}
                changed={teamChanged}
                onChoose={applyTeam}
                onLeave={() => changeChoices({ team: null })}
              />
            )}
          </MyTeams>
        }
        library={
          library.entries.length > 0 && (
            <button
              type="button"
              className="option-card"
              onClick={() => {
                setModeSheetOpen(false);
                librarySheet.show();
              }}
            >
              <span className="option-card-title">Library</span>
              <span className="option-card-desc">
                {library.chosen.workflow
                  ? `“${library.chosen.workflow.item.title}” is chosen for your next message. What you choose below takes its place`
                  : 'Roles, skills, workflows and scheduled tasks, ready to use'}
              </span>
            </button>
          )
        }
        saveTeam={
          intent !== 'auto' && !savedTeams.teams.some((team) => !isChanged(team, setup)) ? (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setModeSheetOpen(false);
                teamsSheet.show(teamFromSetup(setup, '', teamNow?.jobs));
              }}
            >
              Save as my team
            </button>
          ) : null
        }
        onClose={() => setModeSheetOpen(false)}
        onChangeIntent={(next) => {
          leaveWorkflow();
          if (next === 'auto' && teamNow) changeChoices({ team: null });
          applyIntent(next);
        }}
        onChangeSingleAgent={(agentId) => {
          leaveWorkflow();
          setSelectedAgents([agentId]);
          void persistThreadDefaults({ defaultAgents: [agentId], defaultMode: 'parallel' });
        }}
        onChangeQuality={(next) => {
          setQuality(next);
          void persistThreadDefaults({ defaultQuality: next });
        }}
        onChangeCouncilConfig={(next) => {
          setCouncilConfig(next);
          void persistThreadDefaults({ councilConfig: next });
        }}
        onChangeRelayConfig={(next) => {
          setCustomRelay(next);
          void persistThreadDefaults({ relayConfig: next });
        }}
      />

      <TeamsSheet
        {...savedTeams}
        sheet={teamsSheet}
        chosenId={teamNow?.id ?? null}
        providers={providers}
        access={access}
        onChoose={(team) => {
          applyTeam(team);
          teamsSheet.close();
        }}
        onSaved={handleTeamSaved}
        onLeft={(name, putBack) =>
          pushToast(`${name ? `“${name}”` : 'Your team'} was not saved.`, {
            actionLabel: 'Put it back',
            onAction: putBack,
            durationMs: 8000,
          })
        }
      />

      <ScheduleSheet
        open={editedSchedule !== null}
        {...editedSchedule}
        entries={library.entries}
        access={access}
        providers={providers}
        services={services}
        onOpenThread={(threadId) => {
          setEditedSchedule(null);
          librarySheet.close();
          navigateToThread(threadId);
        }}
        onOpenAis={(id) => (id ? aisSheet.showAi(id) : aisSheet.show())}
        onSaved={() => void schedules.refresh()}
        onClose={() => setEditedSchedule(null)}
        onEdit={setEditedSchedule}
        onToast={pushToast}
      />
      <WishSheet edited={editedWish} onClose={() => setEditedWish(null)} onToast={pushToast} />

      <AccessSheet
        open={accessSheetOpen}
        choices={choices}
        overview={access}
        loadFailed={accessFailed}
        agents={nextAgents}
        autoPicks={intent === 'auto'}
        canWrite={canWriteNext}
        providers={providers}
        hasChatGpt={listAvailableAgents(providers).includes('codex')}
        answering={Boolean(activeRun)}
        connections={
          services && (
            <ConnectionSwitches
              connections={services}
              agents={nextAgents}
              task={extras.task?.task}
              onOpenPane={() => {
                setAccessSheetOpen(false);
                librarySheet.show('connections');
              }}
              onToast={pushToast}
            />
          )
        }
        services={services}
        workspace={{
          overview: workspaces.overview,
          isOn: machineHere?.isOn === true,
          knowsYou: machineHere?.knowsYou === true,
          wasUsed: workspaceRuns.size > 0,
          otherUsed: draftThreadId ? otherUsed(runs) : null,
          hasSaid: draftThreadId !== null && runs.some((run) => !workspaceRuns.has(run.id)),
          isAsked: asksWorkspace,
          online: canDecideChanges,
          onSwitch: (isOn) => changeMachine(isOn),
          onLetIn: (knowsYou) => changeMachine(true, knowsYou),
          project,
          isAnswering: isInWorkspace(activeRun),
          onSetUpYes: () => {
            setAccessSheetOpen(false);
            librarySheet.showYes();
          },
          onToast: pushToast,
          onNew: goOnInNew,
        }}
        onChange={changeChoices}
        onOpenAis={() => {
          setAccessSheetOpen(false);
          aisSheet.show();
        }}
        onRetry={() => void refreshAccess()}
        onClose={() => setAccessSheetOpen(false)}
      />

      <BriefSheet
        open={briefSheetOpen}
        threadId={activeThreadId}
        briefMd={activeThread?.briefMd ?? ''}
        previousBriefMd={
          previousBrief?.threadId === activeThreadId ? (previousBrief?.briefMd ?? null) : null
        }
        saving={briefSaving}
        onClose={() => setBriefSheetOpen(false)}
        onSave={handleSaveBrief}
        onUndoLastPatch={async () => {
          if (previousBrief?.threadId !== activeThreadId) return;
          if (await handleSaveBrief(previousBrief?.briefMd ?? '')) setPreviousBrief(null);
        }}
      />

      <ProfileSheet
        open={profileSheetOpen}
        startWith={newNotesAbout}
        profiles={knownProfiles}
        online={canUseLiveSession && online}
        activeThreadProfileId={activeThread?.profileId ?? null}
        activeThreadUseUserProfile={activeThread?.useUserProfile ?? true}
        hasConversation={activeThreadId !== null}
        onClose={() => setProfileSheetOpen(false)}
        onProfilesChanged={refreshProfiles}
        onUpdateThreadProfile={async (profileId, useUserProfile) => {
          if (!activeThreadId) return;
          try {
            const updated = await api.updateThread(activeThreadId, { profileId, useUserProfile });
            showThread(updated);
          } catch {
            pushToast('Could not save that. Nothing was changed.');
          }
        }}
        onToast={(msg) => pushToast(msg)}
      />

      <ConversationMenu
        open={menuOpen && currentThread !== null}
        thread={currentThread}
        online={online && !readOnly}
        onClose={() => setMenuOpen(false)}
        onRename={(title) => currentThread && void changeThread(currentThread.id, { title })}
        onPin={() =>
          currentThread && void changeThread(currentThread.id, { pinned: !currentThread.pinned })
        }
        onSave={async () => {
          if (currentThread) await handleSaveAsFile(currentThread);
        }}
        onArchive={() => currentThread && void handleArchiveThread(currentThread)}
        onDelete={() => currentThread && handleDeleteThreadWithUndo(currentThread)}
      />

      <SettingsSheet
        open={settingsOpen}
        initialTab={settingsTab}
        activeThreadId={activeThreadId}
        themePref={themePref}
        onChangeTheme={setThemePref}
        onOpenAis={() => {
          setSettingsOpen(false);
          aisSheet.show();
        }}
        onSignOut={handleSignOut}
        onClose={() => setSettingsOpen(false)}
        onToast={(msg) => pushToast(msg)}
      />

      <AisSheet
        sheet={aisSheet}
        providers={providers}
        usage={usage}
        access={access}
        accessFailed={accessFailed}
        services={services}
        profiles={knownProfiles}
        threadId={activeThreadId}
        change={aisSheet.open ? describeChange(messages, workItems) : ''}
        online={canUseLiveSession && online}
        onCheckAgain={handleCheckAgain}
        onReconnect={handleReconnectProvider}
        onSwitchLinked={handleSwitchLinked}
        onRefreshUsage={handleRefreshUsage}
        onChangeLimit={handleChangeAccessLimit}
        onReloadAccess={() => void refreshAccess()}
        onOpenNotes={(about) => {
          setNewNotesAbout(about);
          setProfileSheetOpen(true);
        }}
        onOpenConnections={() => {
          closeAroundAis();
          librarySheet.show('connections');
        }}
        onLowered={() => void schedules.refresh()}
        onOpenWork={() => {
          aisSheet.close();
          setWorkOpen(true);
        }}
        onOpenThread={(threadId, messageId) => {
          closeAroundAis();
          navigateToThread(threadId);
          if (messageId) setFound({ threadId, messageId, terms: [] });
        }}
        onToast={pushToast}
      />

      <FullscreenSheet
        item={fullscreenItem}
        onClose={() => setFullscreenItem(null)}
        onToast={(msg) => pushToast(msg)}
      >
        {fullscreenItem?.step && (
          <ToolCallsHere.Provider value={toolCalls.calls}>
            <WorkStepDetails
              step={fullscreenItem.step}
              runs={runs}
              messages={messages}
              workItems={workItems}
              ready={listReadyProviders(providers)}
              usage={usage}
              whereTo={(id) => sayWhereTo(id, providers)}
              onToast={(msg) => pushToast(msg)}
            />
          </ToolCallsHere.Provider>
        )}
      </FullscreenSheet>

      <ChangesSheet
        set={openSet}
        path={changesOpen?.path ?? null}
        misfits={openSet ? listMisfits(messages, openSet.runId) : []}
        online={canDecideChanges}
        loadRows={changes.loadRows}
        onOpenFile={openChangedFile}
        onClose={closeChanges}
        onReload={changes.reloadSoon}
        onLook={(file, keep) => openSet && changes.look(openSet.id, file, keep)}
        onApply={async (files) => {
          if (!openSet) return null;
          const done = await changes.apply(openSet.id, files);
          if ('problem' in done) return done.problem;
          closeChanges();
          return null;
        }}
        onThrowAway={async () => {
          if (!openSet) return null;
          const done = await changes.discard(openSet.id);
          if ('problem' in done) return done.problem;
          closeChanges();
          pushToast('Thrown away. Your folder stays as it is.');
          return null;
        }}
        onAskForChange={(file) => writeAboutChange(`${file.path}: `)}
        onAskAgain={async (file) => {
          const here = openSet?.workspace !== undefined && projectHere?.state === 'in' ? projectHere : null;
          const over = here?.wish?.over ?? [];
          // The one of the Mac is not in the workspace, so it has to go in before anybody can look at it.
          const problem = here && !over.includes(file.path) ? await project.change({ over: [...over, file.path] }) : null;
          if (problem === null) writeAboutChange(askAgainText(file));
          return problem;
        }}
      />

      <WorkSheet
        open={workOpen}
        threadId={activeThreadId}
        changeSets={changes.stored}
        change={workOpen ? describeChange(messages, workItems) : ''}
        online={online}
        providers={providers}
        usage={usage}
        onOpenAis={aisSheet.show}
        onOpenThread={(threadId) => {
          setWorkOpen(false);
          navigateToThread(threadId);
        }}
        onClose={() => setWorkOpen(false)}
        onToast={(msg) => pushToast(msg)}
      />

      {toastHost ? createPortal(notifications, toastHost) : notifications}
    </div>
  );

  return (
    <ShowAi.Provider value={aisSheet.showAi}>
      <MemoryHere.Provider value={memory}>
        <WorkspaceHere.Provider value={workspaceHere}>
          <WorkspaceOfTurns.Provider value={inWorkspace}>{app}</WorkspaceOfTurns.Provider>
        </WorkspaceHere.Provider>
      </MemoryHere.Provider>
    </ShowAi.Provider>
  );
}

