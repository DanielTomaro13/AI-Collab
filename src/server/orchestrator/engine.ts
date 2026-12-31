import crypto from 'node:crypto';
import type { z } from 'zod';
import {
  inBoth,
  type AccessChoice,
  type Citation,
  type RunAccessSnapshot,
  type RunAgentAccess,
  type ToolActivity,
  type TurnAccess,
} from '../../shared/access.js';
import { endedEarly } from '../../shared/again.js';
import { briefHas } from '../../shared/brief.js';
import type { FileRef } from '../../shared/changes.js';
import { decisionEffect } from '../../shared/decisions.js';
import { AppError, ERROR_CODES, FOLDER_AWAY, getActionHint, type ErrorCode } from '../../shared/errors.js';
import { chosenTexts } from '../../shared/library.js';
import {
  linkedOnes,
  readRunLinked,
  type AnswerStage,
  type LinkedStatus,
  type MessageStage,
  type Missed,
  type RunLinked,
} from '../../shared/linked.js';
import { sameWords } from '../../shared/memory.js';
import { parseMentions } from '../../shared/mentions.js';
import {
  CouncilConfigSchema,
  CritiqueVerdictSchema,
  PROVIDER_IDS,
  SynthesisVerdictSchema,
  TeamPlanSchema,
  TeamReviewSchema,
  entriesOf,
  isBuiltIn,
  valuesOf,
  type AdapterEvent,
  type AdapterTurnRequest,
  type AgentMap,
  type AttachmentRecord,
  type CouncilConfig,
  type CritiqueVerdict,
  type DecisionCard,
  type DecisionOption,
  type LeftOut,
  type LinkedId,
  type MessageKind,
  type MessageRecord,
  type PlanCheck,
  type PlanDecision,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
  type RoundKind,
  type RouteDecision,
  type RoutingPolicy,
  type RunMode,
  type RunPhase,
  type RunRecord,
  type RunRoundRecord,
  type SteerTarget,
  type SynthesisVerdict,
  type TeamPlan,
  type TeamPlanSubtask,
  type TeamReview,
  type ThreadRecord,
  type TokenUsage,
  type WorkItemRecord,
} from '../../shared/types.js';
import { projectMissingWords } from '../../shared/machines.js';
import { describeFirstBack, describeNotReady, whyNotReady } from '../../shared/readiness.js';
import { coverMissingSteps, type ThreadTeam } from '../../shared/saved-teams.js';
import { agentName, nameAgents, promptName } from '../../shared/wording.js';
import type { TeamQuestion, WorkShare } from '../../shared/workload.js';
import { accessInRun, lookAtFolder, resolveTurnAccess, snapshotRunAccess, type MachineHere, type MachineProject } from '../access.js';
import { NO_CHANGES } from '../changes/none.js';
import { plainName } from '../connections/results.js';
import { NO_CONNECTIONS, type Connections, type TurnGateway } from '../connections/types.js';
import { assertNoMachine, assertNothingElseUsed } from '../machines/apart.js';
import { MachineEnded, takenOut } from '../machines/ended.js';
import { MACHINE_PROMPT_HASH, PROJECT_PROMPT_HASH } from '../machines/texts.js';
import { NO_MACHINES, type MachineTurnOpen, type Machines } from '../machines/types.js';
import type { ChangeService, ChangeTurn, FollowUp } from '../changes/types.js';
import { DEFAULT_KILL_GRACE_MS } from '../adapters/process-runner.js';
import { withoutZero } from '../adapters/reply-checks.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import { withoutAutoApi } from '../adapters/without-auto-api.js';
import { attachmentInfo, picturesAmong } from '../attachments.js';
import { AccessWatch, FolderLooks } from './access-watch.js';
import { fenceFiles, fileTextLimit, hasAttachedFiles, pickFiles, type ConversationFiles } from './attached-files.js';
import { systemClock, type Clock } from '../clock.js';
import type { AppConfig } from '../config.js';
import { readChosenTexts } from '../db/chosen-texts.js';
import { RunConflictError, type Repository } from '../db/repo.js';
import { removeFromSearch } from '../db/search.js';
import { HookRegistry } from '../hooks/registry.js';
import { assertCalled, assertLinked } from '../linked/check.js';
import { PICTURE_TOKENS, tokensOf } from '../linked/fit.js';
import { whyNoCompany } from '../linked/money.js';
import { createLogger, sanitizePublicErrorDetail, type Logger } from '../logger.js';
import { NOTHING_STANDING, knownGoesAlong, type StandingBlock } from '../memory/block.js';
import { instructionsFor, whatIsKnown } from '../memory/goes-along.js';
import { NO_MEMORY, type Memory } from '../memory/memory.js';
import { extractRemember, isWorthALook, readRemember, whoPoints, type RunRemember } from '../memory/remember.js';
import { TraceStore, type RunTracer } from '../observability/trace.js';
import {
  COMPACTION_INPUT_MAX_CHARS,
  COMPACTION_MAX_PARTS,
  BRIEF_PATCH_MAX_CHARS,
  ROOM_BRIEF_MAX_CHARS,
  TURN_SEPARATOR,
  assembleThreadContext,
  buildCarryoverTurns,
  estimateTokens,
  fenceQuestion,
  notesOf,
  selectTurnsForCompaction,
  truncateHeadTail,
  type AssembledContext,
} from './context-budget.js';
import { extrasToRepeat, readExtras, storedExtras, type RunCeiling, type RunExtras } from './run-extras.js';
import { instructionBytes, textsFor } from './turn-instructions.js';
import { fenceResults, readResults } from './earlier-results.js';
import type { ThreadEventBus } from './event-bus.js';
import { pickStartingPoint, scoreRankings, withFinishedWork, withPartsFirst, type AnswerMaterial } from './finished-work.js';
import { firstInLine, pickLead, shareOf, whoMayLead, whyLess } from './lead.js';
import {
  PROMPT_BUNDLE_HASH,
  PROMPT_BUNDLE_VERSION,
  TOOLS_PROMPT_HASH,
  appendUserSteerRule,
  buildAutoTitleSystemPrompt,
  buildAutoTitleUserPrompt,
  buildCouncilRound1SystemPrompt,
  buildCouncilRound2SystemPrompt,
  buildCouncilShortenedNote,
  buildCouncilSynthesisStart,
  buildCouncilSynthesisSystemPrompt,
  buildDirectSystemPrompt,
  buildRelaySystemPrompt,
  buildSummarySystemPrompt,
  buildSummaryUserPrompt,
  buildTeamAnswerSystemPrompt,
  buildTeamConvergeSystemPrompt,
  buildTeamPlanSystemPrompt,
  buildTeamReviewSystemPrompt,
  buildTeamSubtaskSystemPrompt,
  buildUserSteerBlock,
  critiqueBlockId,
  deanonymizeCritiqueVerdict,
  describeProposalLabels,
  extractFencedTrailer,
  extractJsonObject,
  extractVerdictTrailer,
  fencePeerOutput,
  fenceTaggedBlock,
  fenceWithNonce,
  generateNonce,
  prependTurnFacts,
  sanitizeUntrustedModelOutput,
  shufflePeersForReviewer,
  stripTrailerBlocks,
  type PeerDraftInput,
  type SkippedRelayStepInfo,
  type TeamAccess,
} from './prompts.js';
import {
  listRoutableProviders,
  listTeam,
  providerCanReceiveImages,
  resolveRoutingPolicy,
  pickStandIn,
  routePrompt,
} from './router.js';
import {
  addUsage,
  COPY_TO_COME,
  describeResult,
  joinRounds,
  joinTexts,
  mergeUsage,
  MIN_ROUND_MS,
  partsOwning,
  RunCopy,
  untilStopped,
  wantedFiles,
  withoutBlocks,
} from './run-changes.js';
import { SpendSoFar, TurnBill } from './spend.js';
import {
  collectQuestions,
  extractTeamNotes,
  formatPlanAnswers,
  formatTeamNotes,
  listQuestions,
  parseTeamNotes,
  splitAnswers,
  unknownQuestionId,
  withTidyQuestions,
  withoutAnswered,
  type AskedQuestion,
} from './team-notes.js';
import {
  answersWhole,
  assembleArtifact,
  attributePatches,
  editPlan,
  fitTexts,
  foldExtraParts,
  formatReview,
  formatTeamGoal,
  maxTeamParts,
  moveExtraParts,
  moveFileParts,
  planWithoutLead,
  resolveDependencies,
  runInDependencyOrder,
  sectionsNamedIn,
  unknownSubtaskIds,
  unavailableInputs,
  withUniqueIds,
  withUniqueRoles,
  type AttributedPatch,
  type DependencyPlan,
  type TeamReviewEntry,
  type TeamSection,
} from './teamwork.js';
import {
  fitIntoRoom,
  withinTokens,
  type AroundQuestion,
  type FitPrompt,
  type FittedPrompt,
  type ReadingMatter,
} from './small-room.js';
import { ThreadTitles, readGeneratedTitle } from './thread-titles.js';
import { TrailerFilter, aliasesOf } from './trailer-json.js';
import {
  TurnRecorder,
  WEB_AND_ATTACHED_NOTICE,
  citeAnswer,
  mixNotice,
  keepMisfits,
  uniteCitations,
  withoutFolderPath,
  withFacts,
  withSources,
} from './turn-sources.js';
import { applySecretGuardToStoredText } from '../hooks/secret-guard.js';

const UNCONFIGURED_ERROR_CODES = new Set<string>([
  ERROR_CODES.CLI_NOT_FOUND,
  ERROR_CODES.API_KEY_MISSING,
  ERROR_CODES.PROVIDER_UNAVAILABLE,
]);

/** Failures that end only when a limit resets. */
const LIMIT_ERROR_CODES = new Set<string>([ERROR_CODES.CLI_SUBSCRIPTION_CAP, ERROR_CODES.API_QUOTA_EXCEEDED]);

const DEFAULT_RELAY_ROLES = ['Draft', 'Critique', 'Stress-Test & Refine'] as const;
/** Subtasks stop waiting for their inputs after this many wall-clock timeouts. */
const MAX_DEPENDENCY_WAIT_TURNS = 2;

/** For an answer that is written again while the changes of its first version still wait. */
const EARLIER_CHANGES_NOTE =
  'The user asked you to answer this once more. Some changes in the project files are from your earlier answer to this same request, not from a teammate or the user. Keep, correct, or replace them, and do not make the same change a second time.';
/** Share of the context budget that earlier turns keep when drafts would otherwise fill it. */
const HISTORY_RESERVE_RATIO = 0.25;
/** Allowance for the tags around one fenced block. */
const FENCE_OVERHEAD_CHARS = 160;
/**
 * UTF-8 bytes a prompt may have when a CLI takes it as an argument. Linux allows 128 KiB for
 * one argument and macOS 1 MiB for all of them with the environment; the rest is left for the
 * system prompt that travels with it.
 */
const MAX_ARGUMENT_PROMPT_BYTES = (process.platform === 'linux' ? 116 : 768) * 1024;
const MAX_ARGUMENT_FIT_ATTEMPTS = 5;
/** What is built again after a server found it too long gives up at least a quarter, and that so often at most. */
const LESS_WHEN_TOO_LONG = 0.75;
const TRIES_WHEN_TOO_LONG = 4;

/**
 * Longest a thread delete waits for the thread's own work to stop. One second past the CLI
 * SIGTERM -> SIGKILL grace period, so even a child that ignores SIGTERM is normally gone first.
 */
const THREAD_DELETE_SETTLE_MS = DEFAULT_KILL_GRACE_MS + 1_000;
function asRunAccess(access: TurnAccess | undefined): RunAgentAccess {
  return {
    web: access?.web ?? false,
    files: Boolean(access?.projectDir),
    changes: access?.changes ?? false,
    ...(access?.text ? { text: true } : {}),
    ...(access?.connections ? { connections: access.connections } : {}),
    ...(access?.machine ? { machine: true } : {}),
  };
}

const canUseServicesOf = (own: RunAgentAccess | undefined, other: RunAgentAccess | undefined): boolean =>
  (other?.connections ?? []).every((id) => own?.connections?.includes(id));

/** Whether an agent with `own` rights can take over from one with these. */
function canDoWorkOf(own: RunAgentAccess | undefined, other: RunAgentAccess | undefined): boolean {
  const reads = (access: RunAgentAccess | undefined) => Boolean(access?.files || access?.text);
  return (
    (!other?.web || Boolean(own?.web)) &&
    (!reads(other) || reads(own)) &&
    (!other?.changes || Boolean(own?.changes)) &&
    canUseServicesOf(own, other) &&
    (!other?.machine || own?.machine === true)
  );
}

const accessOf = (run: RunRecord | undefined): RunAccessSnapshot | undefined => run?.configSnapshot.access as RunAccessSnapshot | undefined;

/** A work item does not hold which files its part changes. */
function plannedPart(work: TeamWork, item: WorkItemRecord): Pick<TeamPlanSubtask, 'title' | 'instructions' | 'files'> {
  return work.plan.subtasks.find((part) => part.id === item.subtaskId) ?? item;
}

/** The plan as agents read it, who know each other by the names they are called in prompts. */
function withPromptNames(plan: TeamPlan): unknown {
  return {
    ...plan,
    ...(plan.soloAgent ? { soloAgent: promptName(plan.soloAgent) } : {}),
    subtasks: plan.subtasks.map((part) => ({ ...part, owner: promptName(part.owner) })),
  };
}

/** Messages whose prompt asks for a machine-readable trailer, which is never shown. */
const TRAILER_MESSAGE_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>([
  'critique',
  'synthesis',
  'team_plan',
  'subtask',
  'team_answer',
  'team_review',
  'team_revision',
  'team_converge',
]);

/** Messages the user reads as the run's answer, so a verdict alone is not enough. */
const FINAL_ANSWER_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>([
  'synthesis',
  'team_converge',
]);

/** What the final answer of a team is made of. */
const PART_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>(['subtask', 'team_revision']);

/** The steps of a Collaborate run that have a prompt of their own. */
const TEAM_STEP_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>([
  'team_plan',
  'subtask',
  'team_answer',
  'team_revision',
  'team_review',
  'team_converge',
]);

/** Only its notes, its task or its verdict. Of a linked AI, whose part then has an error of its own. */
const wroteNoPart = ({ agentId, errorCode, rawText }: AgentStreamOutcome): boolean =>
  !isBuiltIn(agentId) && errorCode === ERROR_CODES.MODEL_NO_ANSWER && rawText.trim() !== '';

/** Nothing but a plan for a team: the one that came with the question, or one of its own. */
function isOnlyPlan(prompt: string, written: string): boolean {
  const words = (text: string) => text.replace(/\s+/g, ' ').trim();
  const text = words(written.replace(/^[ \t]*```.*$/gm, ''));
  if (!text.startsWith('{') || !text.endsWith('}') || text.length < 5) return false;
  const given = [...prompt.matchAll(/<work_plan nonce="[^"]*">([^]*?)<\/work_plan>/g)].map(([, plan]) => words(plan!));
  // The second name is one of ours. Whoever was asked for a plan as JSON has no reason to use it.
  return given.some((plan) => plan.includes(text)) || (/"subtasks" ?: ?\[/.test(text) && /"needsRevisionRound" ?:/.test(text));
}

/** What a small model sent in place of its part: the example of the notes, its task, or the plan of the team. */
function sentInstead(written: string, prompt: string, part: { title: string; instructions: string; role: string }): string | null {
  // Lines that only part a text, and signs that nobody sees.
  if (!/[^\s\p{Default_Ignorable_Code_Point}]/u.test(written.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,}|#{1,6})[ \t]*$/gm, ''))) return 'sent its notes';
  if (isOnlyPlan(prompt, written)) return 'repeated its task';
  // A title by itself can be the work, for example a greeting. Its instructions are none.
  if (!part.instructions || !written.includes(part.instructions)) return null;
  const own = [part.instructions, part.title, `Role: ${part.role}`].reduce((left, given) => left.replaceAll(given, ''), written);
  return /[^\s*_#:.-]/.test(own) ? null : 'repeated its task';
}

function describeMissingInput(item: WorkItemRecord, why: string): string {
  return `${item.subtaskId} "${item.title}" (${agentName(item.owner)}): ${why}`;
}

function joinNames(agents: readonly ProviderId[]): string {
  const names = agents.map((id) => agentName(id));
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');
}

/** Subtasks the planner wrote, including any that were unusable and left out of the plan. */
function countListedSubtasks(rawPlanJson: string | null): number {
  if (!rawPlanJson) return 0;
  try {
    const { subtasks } = extractJsonObject(rawPlanJson) as { subtasks?: unknown };
    return Array.isArray(subtasks) ? subtasks.length : 0;
  } catch {
    return 0;
  }
}

export interface OrchestrationEngineDeps {
  config: AppConfig;
  repo: Repository;
  adapters: AdapterRegistryLike;
  eventBus: ThreadEventBus;
  hooks?: HookRegistry;
  changes?: ChangeService;
  /** What agents can use of the owner's services. Missing: nothing. */
  connections?: Connections;
  /** Without it no conversation has a workspace. */
  machines?: Machines;
  /** What the owner wants their AIs to know in every conversation. Missing: nothing. */
  memory?: Memory;
  traceStore?: TraceStore;
  logger?: Logger;
  serverBootId?: string;
  clock?: Clock;
}

/** What the agents of a run are given to read. */
interface RunContext extends AssembledContext {
  fit: FitPrompt;
  /** Titles of the earlier results of which only the start and the end fit in. */
  shortened: string[];
}

export interface StartRunOptions {
  threadId: string;
  content: string;
  mode?: RunMode;
  quality?: QualityTier;
  selectedAgents?: ProviderId[];
  councilConfig?: Partial<CouncilConfig>;
  relayConfig?: RelayStepConfig[];
  idempotencyKey?: string | null;
  attachments?: AttachmentRecord[];
  /** What was changed in the files, for the owner to read. */
  attachmentNotices?: readonly string[];
  /** Ids of files that go into the workspace. */
  givenFiles?: readonly string[];
  parentTurnId?: string | null;
  forkedFromRunId?: string | null;
  routing?: RoutingPolicy;
  priorAnswerContext?: string | null;
  escalateFromRunId?: string | null;
  /** The agents are chosen already, so a name in the text does not choose others. */
  fixedAgents?: boolean;
  /** What the question may use, when that is not what the conversation has switched on now. */
  access?: AccessChoice;
  /** Stays off the paid API also when `AUTO_API_FALLBACK` would use it at a limit. */
  noAutoApi?: boolean;
  /** The team this was asked with, when that is not the one chosen in the conversation now. */
  team?: ThreadTeam | null;
  /** Companies that the screen named before this was sent. Auto asks no other one. */
  shownCompanies?: readonly LinkedId[];
  extras?: RunExtras;
  /** The owner wrote this in the message box. Missing for everything that a button, a shortcut or a task sends. */
  typed?: boolean;
}

export interface StartRunResult {
  run: RunRecord;
  userMessage: MessageRecord | null;
  deduplicated: boolean;
  notices: string[];
}

export type { SteerTarget };

export interface InterjectResult {
  message: MessageRecord;
  appliedTo: SteerTarget;
}

export interface ProceedEarlyResult {
  ok: true;
  completedAgents: ProviderId[];
  skippedAgents: ProviderId[];
}

export interface ResolveDecisionResult {
  message: MessageRecord;
  decisionCard: DecisionCard;
  action: 'followup' | 'another_round' | 'apply_brief';
  triggeredRun?: RunRecord;
  briefMd?: string;
  /** The brief as it was before, for an undo. */
  previousBriefMd?: string;
}

export interface RetryMessageOptions {
  forceApiFallback?: boolean;
}

type EngineRunPhase = RunPhase;

interface PendingSteer {
  messageId: string;
  content: string;
}

interface ActiveRunHandle {
  readonly runId: string;
  readonly threadId: string;
  readonly mode: RunMode;
  readonly quality: QualityTier;
  selectedAgents: ProviderId[];
  readonly councilConfig: CouncilConfig;
  readonly relayConfig: RelayStepConfig[];
  readonly triggerPrompt: string;
  readonly attachments?: AttachmentRecord[];
  readonly abortController: AbortController;
  readonly messageAbortControllers: Map<string, AbortController>;
  readonly r1AgentControllers: Map<ProviderId, AbortController>;
  readonly r1CompletedAgents: Set<ProviderId>;
  readonly tracer: RunTracer;
  readonly startedAt: number;
  phase: EngineRunPhase;
  r1ProceededEarly: boolean;
  stoppedByUser: boolean;
  stopReason?: string;
  degraded: boolean;
  runCostUsd: number;
  needsCompaction: boolean;
  pendingR2Steers: PendingSteer[];
  pendingSynthesisSteers: PendingSteer[];
  pendingNextRoundSteers: PendingSteer[];
  pendingSpecialistSteers: PendingSteer[];
  pendingReviewSteers: PendingSteer[];
  pendingConvergeSteers: PendingSteer[];
  pendingRelaySteers: PendingSteer[];
  /** Every note that applies to this run, oldest first. The pending lists only track announcements. */
  userSteers: PendingSteer[];
  /** Subtasks that have not started yet and will still see a note sent now. */
  waitingSubtasks: number;
  /** Relay steps after the current one. */
  relayStepsLeft: number;
  planWait: PlanWait | null;
  /** How the wait for the plan ended; null while it lasts and when there was none. */
  planOutcome: PlanWaitOutcome['by'] | null;
  /** The result is saved. Only notifications are left, and another turn may already use the run. */
  settled: boolean;
  /** Set once the team starts on its parts. */
  team: LiveTeam | null;
  priorAnswerContext: string | null;
  routeDecision: RouteDecision | null;
  /** Provider whose next turn in this run counts as user-initiated. Used once. */
  userInitiatedAgent: ProviderId | null;
  noAutoApi: boolean;
  /** Where its agents read the project and suggest changes. */
  copy: RunCopy;
  completion: Promise<void>;
}

/** The part of a run that every prompt built for it needs, also after the run has ended. */
type RunNotes = Pick<ActiveRunHandle, 'runId' | 'triggerPrompt' | 'userSteers' | 'copy'>;
type RunRef = Pick<ActiveRunHandle, 'runId' | 'threadId'>;

interface BackgroundWork {
  readonly threadId: string;
  readonly controller: AbortController;
  /** The finished run that gets another turn (a retry or an added agent), which the user can stop. */
  readonly runId?: string;
}

interface FinishedRelayStep {
  stepIndex: number;
  agentId: ProviderId;
  role: string;
  content: string;
  citations?: readonly Citation[];
}

/** The prompts for one agent's turn, and the links that other agents' text in them brings along. */
interface AgentTurn {
  systemPrompt: string;
  /** For the four, which share one prompt. */
  prompt: string;
  /** The same for a linked AI, which gets one of its own in its own room. */
  fit?: FitPrompt;
  sources: Citation[];
  /** Sees to it that a final answer holds the finished work. */
  completeAnswer?: (text: string) => string;
}

/** The texts of one question, as an adapter gets them. */
type PromptTexts = Pick<AdapterTurnRequest, 'systemPrompt' | 'prompt' | 'projectText' | 'changeRules' | 'shorter'>;

/** One message of a finished run, prepared to be written again. */
interface RetryTurn extends AgentTurn {
  /** Set where the message that is written again could suggest file changes. */
  mayChange?: boolean;
  part?: Pick<TeamPlanSubtask, 'title' | 'instructions' | 'files'>;
  round?: RunRoundRecord;
  adoptSources?: boolean;
  attachments?: AttachmentRecord[];
  verdictSchema?: z.ZodType<unknown>;
  transformVerdict?: (verdict: unknown) => unknown;
  /** Called with the new message just before the agent starts on it. */
  started?: (message: MessageRecord) => void;
  /** Puts the result where the run keeps it. */
  finished?: (outcome: AgentStreamOutcome, retry: RetryContext) => Promise<void> | void;
}

interface RetryContext {
  signal: AbortSignal;
  tracer: RunTracer;
  guardPrompt: (prompt: string) => Promise<string>;
  /** False when the user chose how exactly to retry, so nobody else may take over. */
  standIns: boolean;
}

interface RelayPausedState {
  failedStepIndex: number; // 0-based index into relayConfig
  relayConfig: RelayStepConfig[];
  completedSteps: FinishedRelayStep[];
  skippedSteps: SkippedRelayStepInfo[];
  triggerPrompt: string;
}

interface AgentStreamOutcome<TVerdict = unknown> {
  ok: boolean;
  aborted: boolean;
  retryable: boolean;
  agentId: ProviderId;
  message: MessageRecord;
  rawText: string;
  cleanText: string;
  parsedVerdict: TVerdict | null;
  /** The versions of changed files that the agent was sent whole. */
  whole?: readonly FileRef[];
  errorCode?: string;
  errorMessage?: string;
  resetsAtMs?: number;
}

interface ReviewRound {
  parsedReviews: TeamReview[];
  reviews: TeamReviewEntry[];
  patches: AttributedPatch[];
}
const NO_REVIEW: ReviewRound = { parsedReviews: [], reviews: [], patches: [] };

interface CritiqueResultEntry {
  agentId: ProviderId;
  content: string;
  verdict: CritiqueVerdict | null;
  citations?: readonly Citation[];
}

interface CouncilCritique extends CritiqueResultEntry {
  /** The round the critique was written in, counted from Round 1. */
  roundIndex: number;
  /** What `proposal_A`, `proposal_B`, ... meant to the author; empty when unknown. */
  labelToAgent: Record<string, ProviderId>;
}

/** What a "+1 Round" builds on besides the original answers. */
interface PriorCouncilRounds {
  critiques: CouncilCritique[];
  synthesis: string | null;
}

interface SpecialistResult extends TeamSection {
  ok: boolean;
  latencyMs: number;
}

/** What a subtask is written from, besides the plan. */
interface SubtaskInputs {
  /** Finished sections this subtask depends on. */
  inputs: TeamSection[];
  /** One line per planned input that is not available. */
  missingInputs: string[];
  revision?: {
    draft: TeamSection;
    /** Every section as the reviewers saw it. */
    sections: readonly TeamSection[];
    reviews: TeamReviewEntry[];
    patches: AttributedPatch[];
  };
  /** What a teammate had written when the user gave this subtask to someone else. */
  unfinished?: UnfinishedDraft;
  /** Set when the agent did not get to its part, so that this time it is not told of notes. */
  withoutNotes?: boolean;
}

interface UnfinishedDraft {
  author: ProviderId;
  text: string;
  citations: readonly Citation[];
}

/** A part that is not finished, so the user can still give it to another agent. */
interface OpenPart {
  /** The message that is being written; null while the part waits for its turn. */
  messageId: string | null;
  /** Who goes on with the part once the turn that is running has stopped. */
  next: ProviderId | null;
}

interface LiveTeam {
  readonly work: TeamWork;
  readonly participants: ProviderId[];
  /** By work item id. */
  readonly open: Map<string, OpenPart>;
}

interface WorkItemTurn extends SubtaskInputs {
  roundId: string;
  roundIndex: number;
}

/** The plan as the team works from it, the same during a run and when a step is retried later. */
interface TeamWork {
  plan: TeamPlan;
  /** The plan's subtasks, in plan order. */
  items: WorkItemRecord[];
  /** Titles of the subtasks that the user took out. */
  leftOut: string[];
  /** What teammates asked each other after their parts were done, with the answers. */
  questions: TeamQuestion[];
}

/** Everything the final answer is written from. */
interface MergeInputs extends TeamWork {
  participants: ProviderId[];
  sections: TeamSection[];
  /** Patches for sections that were not revised after the reviews. */
  openPatches: AttributedPatch[];
  reviews: TeamReviewEntry[];
}

/** A finished team run as the database holds it. */
interface TeamHistory extends TeamWork {
  /** By subtask id: inputs that could not come, because of the plan or of how the user changed it. */
  unavailable: (subtaskId: string) => string[];
  /** Everyone who was available when the run started. */
  participants: ProviderId[];
  /** The work item that each message was written for. */
  itemOf: Map<string, WorkItemRecord>;
  /** What a teammate had written of a part before the user gave it to the author of this message. */
  unfinishedBefore: (message: MessageRecord) => UnfinishedDraft | undefined;
  /** By work item: the newest version from before a revision, which is what reviewers read. */
  drafts: Map<string, TeamSection>;
  /** By work item: the newest version, revised or not. */
  sections: Map<string, TeamSection>;
  reviews: TeamReviewEntry[];
  patches: AttributedPatch[];
}

type PlanWaitOutcome =
  | { by: 'user'; decision: PlanDecision }
  | { by: 'timeout' }
  | { by: 'stopped' };

/** A team plan that waits for the user's answer. */
interface PlanWait {
  /** When the team starts by itself. Null when it waits for as long as the user needs. */
  deadlineMs: number | null;
  readonly plan: TeamPlan;
  /** The agents that may own a subtask. */
  readonly participants: ProviderId[];
  /** An answer is being checked. The deadline waits for it, because the user was in time. */
  answering: boolean;
  /** Takes the deadline away. */
  readonly hold: () => void;
  /** Ends the wait. Only the first call counts. */
  readonly settle: (outcome: PlanWaitOutcome) => void;
}

interface CritiqueTally {
  stanceCounts: Record<'kept' | 'revised' | 'merged', number>;
  revisions: Array<{ agentId: ProviderId; stance: CritiqueVerdict['stance']; refutedBy?: string }>;
  rankingScores: Array<{ agentId: string; points: number }>;
  averageConfidence: number | null;
  topRisks: Array<{ agentId: ProviderId; risk: string }>;
  missingCritiques: ProviderId[];
}

/** Who gets the one shared prompt. A linked AI gets one of its own and changes nothing in this one. */
function whoShares(readers: readonly ProviderId[]): readonly ProviderId[] {
  const four = readers.filter(isBuiltIn);
  return four.length > 0 ? four : readers;
}

function dedupeProviders(list: readonly ProviderId[]): ProviderId[] {
  const seen = new Set<ProviderId>();
  const out: ProviderId[] = [];
  for (const id of list) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Only a synthesis that a later round challenged is part of what has to be answered now. */
function challengedSynthesis(history: {
  critiques: readonly CouncilCritique[];
  synthesis: { content: string; roundIndex: number } | null;
}): string | null {
  const { critiques, synthesis } = history;
  return synthesis && critiques.some((c) => c.roundIndex > synthesis.roundIndex) ? synthesis.content : null;
}

function defaultRelayStepsForAgents(agents: readonly ProviderId[]): RelayStepConfig[] {
  return agents.map((agentId, idx) => ({
    agentId,
    role: DEFAULT_RELAY_ROLES[idx] ?? `Step ${idx + 1}`,
  }));
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildCritiqueTally(
  critiques: readonly CritiqueResultEntry[],
  expectedAgents: readonly ProviderId[],
): CritiqueTally {
  const stanceCounts: Record<'kept' | 'revised' | 'merged', number> = {
    kept: 0,
    revised: 0,
    merged: 0,
  };
  const revisions: CritiqueTally['revisions'] = [];
  const confidences: number[] = [];
  const topRisks: CritiqueTally['topRisks'] = [];

  const succeededSet = new Set<ProviderId>();

  for (const c of critiques) {
    succeededSet.add(c.agentId);
    if (!c.verdict) continue;

    stanceCounts[c.verdict.stance] += 1;
    revisions.push({
      agentId: c.agentId,
      stance: c.verdict.stance,
      ...(c.verdict.refuted_by ? { refutedBy: c.verdict.refuted_by } : {}),
    });

    if (typeof c.verdict.confidence === 'number') {
      confidences.push(c.verdict.confidence);
    }

    if (c.verdict.top_risk && c.verdict.top_risk.trim().length > 0) {
      topRisks.push({ agentId: c.agentId, risk: c.verdict.top_risk.trim() });
    }
  }

  const rankingScores = Array.from(scoreRankings(critiques.map((c) => c.verdict)).entries())
    .map(([agentId, points]) => ({ agentId, points }))
    .sort((a, b) => b.points - a.points || a.agentId.localeCompare(b.agentId));

  const averageConfidence =
    confidences.length > 0
      ? Number((confidences.reduce((a, b) => a + b, 0) / confidences.length).toFixed(2))
      : null;

  const missingCritiques = expectedAgents.filter((a) => !succeededSet.has(a));

  return {
    stanceCounts,
    revisions,
    rankingScores,
    averageConfidence,
    topRisks,
    missingCritiques,
  };
}

function formatTallyBlock(tally: CritiqueTally, roundIndex: number, nonce: string): string {
  const lines: string[] = [
    `Stances: kept=${tally.stanceCounts.kept}, revised=${tally.stanceCounts.revised}, merged=${tally.stanceCounts.merged}`,
  ];
  if (tally.averageConfidence !== null) {
    lines.push(`Average R${roundIndex} Confidence: ${tally.averageConfidence}`);
  }
  if (tally.rankingScores.length > 0) {
    lines.push(
      `Ranking Tally (Borda points): ${tally.rankingScores
        .map((r) => `${sanitizeUntrustedModelOutput(promptName(r.agentId))}=${r.points}`)
        .join(', ')}`,
    );
  }
  if (tally.revisions.length > 0) {
    lines.push(
      `Per-Agent Stances: ${tally.revisions
        .map(
          (r) =>
            `${promptName(r.agentId)}:${r.stance}${
              r.refutedBy ? `(refuted_by:${sanitizeUntrustedModelOutput(promptName(r.refutedBy))})` : ''
            }`,
        )
        .join(', ')}`,
    );
  }
  if (tally.topRisks.length > 0) {
    lines.push(
      `Top Risks:\n${tally.topRisks
        .map((r) => `- ${promptName(r.agentId)}: ${sanitizeUntrustedModelOutput(r.risk)}`)
        .join('\n')}`,
    );
  }
  if (tally.missingCritiques.length > 0) {
    lines.push(
      `Missing R${roundIndex} Critiques (failed/aborted): ${tally.missingCritiques.map(promptName).join(', ')}`,
    );
  }
  return fenceWithNonce('critique_tally', nonce, lines.join('\n'));
}

export function parseSynthesisVerdictSafe(json: string | null): SynthesisVerdict | null {
  if (!json) return null;
  try {
    const raw: unknown = JSON.parse(json);
    const res = SynthesisVerdictSchema.safeParse(raw);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

function withDecisionId(verdict: SynthesisVerdict): SynthesisVerdict {
  const card = verdict.decision_card;
  return card && !card.id
    ? { ...verdict, decision_card: { ...card, id: crypto.randomUUID() } }
    : verdict;
}

/** For work that somebody has to take over: linked AIs come after the four, who are quicker and take in more. */
const fourFirst = (agents: readonly ProviderId[]): ProviderId[] => [...agents.filter(isBuiltIn), ...linkedOnes(agents)];

function parseTeamReviewSafe(json: string | null): TeamReview | null {
  try {
    const parsed = TeamReviewSchema.safeParse(JSON.parse(json ?? 'null'));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseTeamPlanSafe(json: string | null | undefined): TeamPlan | null {
  try {
    return TeamPlanSchema.parse(JSON.parse(json ?? 'null'));
  } catch {
    return null;
  }
}

export class OrchestrationEngine {
  private readonly config: AppConfig;
  private readonly repo: Repository;
  private readonly adapters: AdapterRegistryLike;
  private readonly eventBus: ThreadEventBus;
  private readonly hooks: HookRegistry;
  private readonly changes: ChangeService;
  private readonly connections: Connections;
  private readonly machines: Machines;
  private readonly memory: Memory;
  private readonly traceStore: TraceStore;
  private readonly logger: Logger;
  private readonly serverBootId: string;

  private readonly activeRuns = new Map<string, ActiveRunHandle>();
  /** By message, until the first word of it. */
  private readonly stages = new Map<string, { threadId: string; stage: AnswerStage }>();
  private readonly pendingNextRoundSteersByRun = new Map<string, PendingSteer[]>();
  private readonly clock: Clock;
  readonly titles: ThreadTitles;
  private readonly backgroundControllers = new Set<AbortController>();
  private readonly backgroundTasks = new Map<Promise<void>, BackgroundWork>();
  private readonly threadDeletions = new Map<string, Promise<boolean>>();
  private readonly decisionsInProgress = new Set<string>();
  /** The runs and agents for which the owner knows that tools were left out. */
  private readonly toldLeftOut = new Set<string>();
  private readonly folderLooks = new FolderLooks((folder) => lookAtFolder(folder, this.config));
  private shuttingDown = false;

  constructor(deps: OrchestrationEngineDeps) {
    this.config = deps.config;
    this.repo = deps.repo;
    this.adapters = deps.adapters;
    this.eventBus = deps.eventBus;
    this.titles = new ThreadTitles(deps.repo, deps.eventBus);
    this.hooks = deps.hooks ?? new HookRegistry();
    this.changes = deps.changes ?? NO_CHANGES;
    this.connections = deps.connections ?? NO_CONNECTIONS;
    this.machines = deps.machines ?? NO_MACHINES;
    this.memory = deps.memory ?? NO_MEMORY;
    this.logger = deps.logger ?? createLogger(deps.config.logLevel);
    this.traceStore =
      deps.traceStore ??
      new TraceStore({
        dataDir: deps.config.dataDir,
        includeContent: deps.config.traceIncludeContent,
        logger: this.logger,
      });
    this.serverBootId = deps.serverBootId ?? crypto.randomUUID();
    this.clock = deps.clock ?? systemClock;
  }

  /**
   * Returns active run IDs currently executing in memory.
   */
  getActiveRunIds(): string[] {
    return Array.from(this.activeRuns.keys());
  }

  /** The work of a run that can still be stopped or steered. */
  private runInProgress(runId: string): ActiveRunHandle | undefined {
    const handle = this.activeRuns.get(runId);
    return handle?.settled ? undefined : handle;
  }

  /**
   * Awaits completion of an active run (if still executing). Useful for tests and graceful stops.
   */
  async waitForRun(runId: string): Promise<void> {
    const handle = this.activeRuns.get(runId);
    if (handle) {
      await handle.completion;
    }
  }

  /**
   * Awaits all currently running runs and background tasks (auto-title, compaction, retries).
   */
  async waitForIdle(): Promise<void> {
    const active = Array.from(this.activeRuns.values()).map((h) => h.completion);
    const bg = Array.from(this.backgroundTasks.keys());
    await Promise.allSettled([...active, ...bg]);
  }

  // ===========================================================================
  // Primary Entry Point: startRun
  // ===========================================================================

  async startRun(opts: StartRunOptions): Promise<StartRunResult> {
    if (this.shuttingDown) {
      throw new AppError({
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'AI-Collab is stopping on your Mac. Send this again when it runs.',
        status: 503,
        retryable: true,
      });
    }

    const thread = this.repo.getThread(opts.threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    const shared = this.questionToShare(opts);
    const rawContent = shared?.content ?? opts.content ?? '';
    const attachments = shared ? this.repo.listAttachmentsByMessage(shared.id) : opts.attachments;
    if (rawContent.trim().length === 0 && !attachments?.length && !opts.givenFiles?.length) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Write something first.',
        status: 400,
      });
    }

    // 1. Check Idempotency-Key deduplication early so 5G double-taps return the exact original run
    if (opts.idempotencyKey) {
      const deduped = this.repo.getRunByIdempotencyKey(opts.threadId, opts.idempotencyKey);
      if (deduped) {
        const userMessage = deduped.triggerMsgId
          ? (this.repo.getMessage(deduped.triggerMsgId) ?? null)
          : null;
        return { run: deduped, userMessage, deduplicated: true, notices: [] };
      }
    }

    // Reject a busy thread before any Fast-LLM router call so a 409 cannot leak prompt text
    // or spend classifier tokens while another run already holds the lock.
    const activeBeforeRoute = this.repo.getActiveRun(opts.threadId);
    if (activeBeforeRoute) {
      throw new RunConflictError(activeBeforeRoute);
    }
    const extras = this.extrasFor(opts);
    const access = this.snapshotAccess(thread.id, PROVIDER_IDS, opts.access, extras?.ceiling);
    this.assertFolderFree(thread.id, access);
    if (access?.projectId || access?.connections) assertNoMachine(this.repo.db, thread);

    this.titles.nameAfterQuestion(thread, rawContent);

    // 2. Secret-guard BEFORE any router LLM call, then resolve routing.
    const earlyGuard = applySecretGuardToStoredText(rawContent, this.config.secretGuardMode);
    const routingPrompt = earlyGuard.text;
    // A part of a workflow names its agents itself, and brings along what they are told.
    const isPart = Boolean(extras?.partOf);
    const fixedAgents = opts.fixedAgents || isPart;
    const parsedMentions = parseMentions(fixedAgents ? '' : routingPrompt, this.adapters.linkedMentions());
    assertCalled(this.adapters, parsedMentions.mentionedAgents);
    // A team goes on without those that are gone, like without anybody else who is not ready.
    if (!isPart && !(opts.team === undefined ? thread.team : opts.team)) {
      const steps = opts.relayConfig?.map((step) => step.agentId) ?? [];
      assertLinked(this.adapters, [...(opts.selectedAgents ?? []), ...steps], 'Nobody was asked.');
    }
    const qualityHint: QualityTier = opts.quality ?? thread.defaultQuality;
    const routingPolicy = resolveRoutingPolicy({
      routing: opts.routing,
      mode: opts.mode,
      selectedAgents: opts.selectedAgents,
    });

    const pictures = picturesAmong(attachments);
    // Workflows and whatever starts by itself go without a workspace.
    const mayHaveMachine = !isPart && !extras?.unattended && (!opts.access || opts.access.machine === true);
    const oneOf = mayHaveMachine ? this.whoMayUseMachine(thread.id) : [];
    const project = mayHaveMachine && !opts.access?.withoutProject ? this.projectIn(thread.id) : undefined;
    const wantsRelay = routingPolicy === 'manual' && (opts.mode ?? thread.defaultMode) === 'relay';
    const { mentionedAgents, hadAll } = parsedMentions;
    const chosenAgents = opts.selectedAgents?.length ? opts.selectedAgents : thread.defaultAgents;
    const firstStep = opts.relayConfig?.[0] ?? thread.relayConfig[0];
    /** In a workspace pictures are files, so the first one there gets them whatever it can look at itself. */
    const getsFiles = (starter: ProviderId | undefined): boolean => starter !== undefined && oneOf.includes(starter);
    const assertStarterSees = (step: RelayStepConfig | undefined): void => {
      if (pictures && !getsFiles(step?.agentId)) this.assertStarterSeesPictures(step, extras?.neverPaid || oneOf.length > 0);
    };
    if (wantsRelay && !mentionedAgents) assertStarterSees(firstStep);
    /** Whom the question names or the owner chose. Null: Auto asks somebody, and that is one of `oneOf` when any is ready. */
    const called = mentionedAgents ?? (routingPolicy === 'manual' ? chosenAgents : null);
    const starter = (wantsRelay && !mentionedAgents && firstStep?.agentId) || called?.[0];
    const goesIn = oneOf.length > 0 && !hadAll && (called === null || ((called.length === 1 || wantsRelay) && getsFiles(starter)));

    const route = (hasAttachments: boolean): Promise<RouteDecision> => routePrompt(
      {
        config: this.config,
        repo: this.repo,
        adapters: opts.noAutoApi ? withoutAutoApi(this.adapters) : this.adapters,
        neverPaid: extras?.neverPaid,
      },
      {
        prompt: fixedAgents ? routingPrompt.replaceAll('@', '') : routingPrompt,
        threadId: opts.threadId,
        quality: qualityHint,
        routing: routingPolicy,
        mode: routingPolicy === 'manual' ? (opts.mode ?? thread.defaultMode) : opts.mode,
        selectedAgents: routingPolicy === 'manual' ? chosenAgents : opts.selectedAgents,
        hasAttachments,
        prefer: PROVIDER_IDS.filter((id) => access?.agents[id]?.changes || (oneOf.includes(id) && this.maySuggest(id, project))),
        ...(oneOf.length > 0 ? { oneOf } : {}),
        shownCompanies: opts.shownCompanies,
      },
    );
    let routeDecision = await route(Boolean(pictures) && !goesIn);
    // Auto took somebody whom the question names, and that one has no workspace.
    if (pictures && goesIn && !routeDecision.agents.some((id) => oneOf.includes(id))) routeDecision = await route(true);

    const mode: RunMode = routeDecision.resolvedMode;
    const quality: QualityTier = opts.quality ?? routeDecision.quality ?? thread.defaultQuality;
    const councilConfig = CouncilConfigSchema.parse({
      ...thread.councilConfig,
      ...(opts.councilConfig ?? {}),
    });

    let selectedAgents: ProviderId[] = dedupeProviders(routeDecision.agents);

    let relayConfig: RelayStepConfig[] = [];
    if (mode === 'relay') {
      if (opts.relayConfig && opts.relayConfig.length > 0) {
        relayConfig = [...opts.relayConfig];
      } else if (thread.relayConfig.length > 0 && !parsedMentions.mentionedAgents) {
        relayConfig = [...thread.relayConfig];
      } else {
        relayConfig = defaultRelayStepsForAgents(selectedAgents);
      }
      if (parsedMentions.mentionedAgents && parsedMentions.mentionedAgents.length > 0) {
        relayConfig = defaultRelayStepsForAgents(selectedAgents);
      } else {
        selectedAgents = dedupeProviders(relayConfig.map((s) => s.agentId));
      }
    }

    const chosenTeam = isPart ? null : thread.team;
    const team = routingPolicy !== 'manual' ? null : opts.team === undefined ? chosenTeam : opts.team;
    if (team && routeDecision.source === 'manual' && relayConfig.length > 0) {
      ({ steps: relayConfig, leftOut: routeDecision.leftOut } = await this.coverMissingAgents(
        relayConfig,
        routeDecision.leftOut,
      ));
      selectedAgents = dedupeProviders(relayConfig.map((step) => step.agentId));
    }
    if (mode === 'relay' && (team || goesIn)) assertStarterSees(relayConfig[0]);

    // A relay keeps its steps, so an agent that was left out may take part after all.
    if (routeDecision.leftOut) {
      routeDecision.leftOut = routeDecision.leftOut.filter(({ agent }) => !selectedAgents.includes(agent));
    }

    if (selectedAgents.length === 0) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Choose at least one agent.',
        status: 422,
      });
    }

    // 3. Fail fast (422) if @mention targets an unconfigured agent, or if zero selected agents are configured
    const usabilityChecks = await Promise.all(
      selectedAgents.map(async (agentId) => ({
        agentId,
        usable: await this.adapters.isUsable(agentId),
      })),
    );

    const isExplicitMention = parsedMentions.mentionedAgents !== null && !parsedMentions.hadAll;
    const unconfiguredAgents = usabilityChecks.filter(
      (c) => !c.usable.ok && (!c.usable.code || UNCONFIGURED_ERROR_CODES.has(c.usable.code)),
    );

    if (isExplicitMention && unconfiguredAgents.length > 0) {
      const first = unconfiguredAgents[0]!;
      throw new AppError({
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message:
          first.usable.message ??
          `${agentName(first.agentId)} is not ready right now.`,
        status: 422,
        provider: first.agentId,
        retryable: false,
        actionHint: getActionHint(first.usable.code ?? ERROR_CODES.PROVIDER_UNAVAILABLE, first.agentId),
      });
    }

    if (unconfiguredAgents.length === selectedAgents.length) {
      const first = unconfiguredAgents[0]!;
      throw new AppError({
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message: first.usable.message ?? 'None of the chosen agents is ready right now.',
        status: 422,
        provider: first.agentId,
        retryable: false,
        actionHint: getActionHint(first.usable.code ?? ERROR_CODES.PROVIDER_UNAVAILABLE, first.agentId),
      });
    }

    // One AI, or several after each other. Side by side they would all work in the same folder.
    const worksAlone = mode === 'relay' || (mode === 'parallel' && selectedAgents.length === 1);
    const inMachine = worksAlone && selectedAgents.some((id) => oneOf.includes(id));

    // 4. Daily spend budget check.
    if (!extras?.neverPaid) this.assertDailyBudget(selectedAgents, Boolean(pictures) && !inMachine);

    // 5. Execute `before_turn` intercept hook chain (includes secret-guard veto/redact!)
    const hookResult = await this.hooks.runBeforeTurn({
      threadId: opts.threadId,
      prompt: routingPrompt,
      mode,
      quality,
      selectedAgents,
      attachments,
    });

    if (hookResult.action === 'veto') {
      throw new AppError({
        code: (hookResult.code as ErrorCode) ?? ERROR_CODES.VALIDATION_ERROR,
        message: hookResult.message,
        status: hookResult.status ?? 422,
        retryable: hookResult.retryable ?? false,
        actionHint: hookResult.actionHint,
      });
    }

    const sanitizedPrompt = hookResult.context.prompt;
    const notices = [...hookResult.notices, ...(opts.attachmentNotices ?? [])];

    const [only] = selectedAgents;
    if (routeDecision.source === 'mention' && only && opts.mode && opts.mode !== 'parallel' && mode === 'parallel') {
      const name = agentName(only);
      notices.push(`You named only ${name}, so ${name} answers alone this time.`);
    }

    // The page itself says so when somebody was left out.
    if (mode === 'collaborate' && selectedAgents.length === 1 && !routeDecision.leftOut?.length) {
      notices.push(`Only ${nameAgents(selectedAgents)} takes part, so it does the work alone.`);
    }

    if (pictures && !extras?.neverPaid && !inMachine) {
      const apiImageAgents = selectedAgents.filter(
        (id) =>
          !this.adapters.getCapabilities(id).supportsImages && this.adapters.hasApiFallback(id),
      );
      if (apiImageAgents.length > 0) {
        notices.push(
          `Pictures go through the paid API of ${apiImageAgents
            .map((id) => agentName(id))
            .join(' and ')}.`,
        );
      }
    }

    if (inMachine) assertNothingElseUsed(this.repo.db, thread.id);
    // Whoever asks the same question of somebody else sees that its files are only named to that one.
    if (opts.givenFiles?.length && !inMachine && !opts.fixedAgents) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Your files go into the workspace. To use it, ask one AI that may, or a Relay.',
        status: 422,
      });
    }
    const withoutMachine: AgentMap<string> = {};
    if (mayHaveMachine && thread.machine?.isOn && worksAlone) {
      for (const agent of selectedAgents.filter((id) => !oneOf.includes(id))) {
        // In a Relay the others have it, so only what the owner may not expect is said there.
        const why = mode === 'relay' ? this.whyNotWithProject(thread.id, agent) : this.whyNoMachine(thread.id, agent);
        if (!why) continue;
        const words = this.withoutMachineWords(agent, why);
        notices.push(words);
        if (this.hasProject(thread.id)) withoutMachine[agent] = words;
      }
    }

    this.assertThreadOpen(opts.threadId);

    // 6. Atomically create user message + run (enforcing Idempotency-Key & single active run lock)
    const runId = crypto.randomUUID();
    const userMsgId = shared?.id ?? crypto.randomUUID();
    const typed = !shared && this.isTyped(opts, sanitizedPrompt);
    const moderatorAgent =
      mode === 'council' || mode === 'collaborate'
        ? this.resolveInitialModerator(councilConfig, selectedAgents)
        : null;

    const txResult = this.repo.db.transaction(() => {
      // Check idempotency key again inside BEGIN IMMEDIATE
      if (opts.idempotencyKey) {
        const deduped = this.repo.getRunByIdempotencyKey(opts.threadId, opts.idempotencyKey);
        if (deduped) {
          const existingMsg = deduped.triggerMsgId
            ? (this.repo.getMessage(deduped.triggerMsgId) ?? null)
            : null;
          return { run: deduped, userMessage: existingMsg, deduplicated: true };
        }
      }

      // Check active run lock before creating user message so 409 leaves zero dangling messages
      const activeRun = this.repo.getActiveRun(opts.threadId);
      if (activeRun) {
        throw new RunConflictError(activeRun);
      }

      const access = this.accessFacts(opts.threadId, selectedAgents, opts.access, extras?.ceiling, inMachine);
      const asked = { typed, mode, question: sanitizedPrompt, changes: access.access?.changes === true };
      const createdRun = this.repo.createRun({
        id: runId,
        threadId: opts.threadId,
        triggerMsgId: userMsgId,
        idempotencyKey: opts.idempotencyKey ?? null,
        mode,
        quality,
        selectedAgents,
        moderatorAgent,
        configSnapshot: {
          councilConfig,
          relayConfig,
          // Only a relay goes on later with what it was started with.
          ...(opts.noAutoApi && mode === 'relay' ? { noAutoApi: true } : {}),
          promptBundleHash: PROMPT_BUNDLE_HASH,
          ...access,
          ...this.linkedFacts(selectedAgents, quality),
          routing: routeDecision,
          ...(team ? { team } : {}),
          ...(opts.escalateFromRunId ? { escalateFromRunId: opts.escalateFromRunId } : {}),
          ...(opts.priorAnswerContext ? { priorAnswerContext: opts.priorAnswerContext } : {}),
          ...(parsedMentions.rawMentions.length > 0 ? { mentions: parsedMentions.rawMentions } : {}),
          ...(extras ? { extras } : {}),
          ...(access.access?.machine ? {} : this.rememberFacts(opts.threadId, asked, selectedAgents, quality)),
          ...(entriesOf(withoutMachine).length > 0 ? { withoutMachine } : {}),
        },
        promptBundleVersion: PROMPT_BUNDLE_VERSION,
        status: 'running',
        serverBootId: this.serverBootId,
        parentTurnId: opts.parentTurnId ?? null,
        forkedFromRunId: opts.forkedFromRunId ?? null,
      });

      if (shared) return { run: createdRun.run, userMessage: shared, deduplicated: false };

      const userMessage = this.repo.createMessage({
        id: userMsgId,
        threadId: opts.threadId,
        runId: createdRun.run.id,
        role: 'user',
        kind: 'prompt',
        content: sanitizedPrompt,
        status: 'completed',
        typed,
      });
      for (const attachment of opts.attachments ?? []) {
        this.repo.createAttachment({ ...attachment, messageId: userMessage.id });
      }
      if (opts.givenFiles?.length) this.machines.sendGiven(opts.threadId, userMessage.id, opts.givenFiles);

      return { run: createdRun.run, userMessage, deduplicated: false };
    });

    if (txResult.deduplicated) {
      return {
        run: txResult.run,
        userMessage: txResult.userMessage,
        deduplicated: true,
        notices: [],
      };
    }

    // 7. Broadcast routing decision, then `run.started` and any hook notices
    this.eventBus.publish({
      threadId: opts.threadId,
      runId: txResult.run.id,
      type: 'run.routed',
      payload: { routeDecision, run: txResult.run },
    });
    this.eventBus.publish({
      threadId: opts.threadId,
      runId: txResult.run.id,
      type: 'run.started',
      payload: {
        run: txResult.run,
        userMessage: txResult.userMessage,
        promptMessage: txResult.userMessage,
        ...(attachments?.length
          ? { attachments: this.repo.listAttachmentsByMessage(userMsgId).map(attachmentInfo) }
          : {}),
        ...(opts.givenFiles?.length ? { givenFiles: this.machines.givenIn(opts.threadId).filter(({ messageId }) => messageId === userMsgId) } : {}),
        routeDecision,
      },
    });

    if (earlyGuard.notice) {
      notices.unshift(earlyGuard.notice);
    }
    const mix = this.mixNotice(txResult.run);
    if (mix) notices.push(mix);
    if (attachments && attachments.length > (pictures?.length ?? 0) && !accessOf(txResult.run)?.machine) {
      notices.push(...this.fileNotices(txResult.run));
    }

    for (const notice of notices) {
      this.eventBus.publish({
        threadId: opts.threadId,
        runId: txResult.run.id,
        type: 'run.notice',
        payload: { message: notice },
      });
    }

    // 8. Register active run handle & launch async execution immediately
    const handle = this.createRunHandle({
      run: txResult.run,
      councilConfig,
      relayConfig,
      triggerPrompt: sanitizedPrompt,
      attachments: pictures,
      priorAnswerContext: opts.priorAnswerContext ?? null,
      routeDecision,
      userInitiatedAgent:
        !extras?.unattended &&
        routeDecision.agents.length === 1 &&
        (routeDecision.source === 'manual' || routeDecision.source === 'mention')
          ? routeDecision.agents[0]!
          : null,
      noAutoApi: opts.noAutoApi,
    });

    handle.completion = this.executeRun(handle);

    return {
      run: txResult.run,
      userMessage: txResult.userMessage,
      deduplicated: false,
      notices,
    };
  }

  // ===========================================================================
  // Interactive Controls: Stop, Cancel Card, Retry, Ask Missing, Steer, Proceed
  // ===========================================================================

  /**
   * Aborts an active run cleanly, preserving partial streamed text as `aborted`
   * and flushing all buffered events.
   */
  async stopRun(runId: string, reason = 'user_stop'): Promise<RunRecord> {
    const handle = this.runInProgress(runId);
    if (handle) {
      handle.stoppedByUser = true;
      handle.stopReason = reason;
      handle.abortController.abort();
      this.eventBus.flush();

      // Wait briefly for graceful finalization (bounded so HTTP stop never hangs)
      await Promise.race([
        handle.completion,
        new Promise<void>((resolve) => setTimeout(resolve, 4500)),
      ]);

      return this.repo.getRun(runId) ?? {
        id: runId,
        threadId: handle.threadId,
        triggerMsgId: null,
        idempotencyKey: null,
        mode: handle.mode,
        quality: handle.quality,
        selectedAgents: handle.selectedAgents,
        moderatorAgent: null,
        configSnapshot: {},
        promptBundleVersion: PROMPT_BUNDLE_VERSION,
        status: 'aborted',
        currentRound: 0,
        errorCode: ERROR_CODES.RUN_ABORTED,
        errorMessage: reason,
        serverBootId: this.serverBootId,
        parentTurnId: null,
        forkedFromRunId: null,
        planJson: null,
        artifactMd: null,
        startedAt: handle.startedAt,
        finishedAt: Date.now(),
      };
    }

    const existing = this.repo.getRun(runId);
    if (!existing) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    const turns = [...this.backgroundTasks].filter(([, work]) => work.runId === runId);
    if (turns.length > 0) {
      // A retry or an added agent belongs to a run that had already ended, so the run gets the
      // status back that it had before.
      for (const [, work] of turns) work.controller.abort();
      await Promise.race([
        Promise.allSettled(turns.map(([task]) => task)),
        new Promise<void>((resolve) => setTimeout(resolve, 4500)),
      ]);
      return this.repo.getRun(runId) ?? existing;
    }

    this.closeAbandonedWork(existing);
    if (
      existing.status === 'paused_on_error' ||
      existing.status === 'waiting_steer' ||
      existing.status === 'running' ||
      existing.status === 'queued'
    ) {
      const updated = this.repo.updateRunStatus(runId, 'aborted', {
        errorCode: ERROR_CODES.RUN_ABORTED,
        errorMessage: reason,
      })!;
      this.eventBus.publish({
        threadId: existing.threadId,
        runId,
        type: 'run.completed',
        payload: {
          runId,
          status: 'aborted',
          reason,
          // What the run stored before its end could not be stored, such as the parts of a team.
          run: updated,
        },
      });
      return updated;
    }

    return existing;
  }

  /** Closes, also on open pages, what a run left open whose end could not be stored, as on a full disk. */
  private closeAbandonedWork(run: RunRecord): void {
    this.eventBus.flush();
    this.endOpenSteps(run.id);
    const { rounds, parts, messages } = this.repo.closeOpenWork(run, 'aborted');
    const publish = (type: Parameters<ThreadEventBus['publish']>[0]['type'], payload: Record<string, unknown>) =>
      this.eventBus.publish({ threadId: run.threadId, runId: run.id, type, payload });

    for (const message of messages) publish('message.done', { message });
    for (const part of parts) {
      if (part.status !== 'failed') continue;
      const { status, messageId } = part;
      publish('team.subtask.done', { ...this.describeSubtask(part, part.owner), status, ok: false, messageId });
    }
    for (const { id: roundId, roundIndex, roundKind, status } of rounds) {
      publish('round.completed', { roundId, roundIndex, roundKind, status });
    }
  }

  /**
   * Cancels a single agent card mid-stream without cancelling sibling agents.
   */
  cancelMessage(runId: string, messageId: string): boolean {
    const handle = this.runInProgress(runId);
    // A finished run has one turn at a time, so the card that streams is the one being retried.
    const ctrl = handle
      ? handle.messageAbortControllers.get(messageId)
      : this.repo.getMessage(messageId)?.status === 'streaming'
        ? [...this.backgroundTasks.values()].find((work) => work.runId === runId)?.controller
        : undefined;
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  /**
   * Council R1 escape hatch ("Proceed with 2"): once at least 2 R1 drafts have completed,
   * aborts remaining stragglers and immediately advances into Round 2 Cross-Critique.
   */
  proceedEarly(runId: string): ProceedEarlyResult {
    const handle = this.activeRuns.get(runId);
    if (!handle || handle.mode !== 'council' || handle.phase !== 'r1') {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'You can only go on early while the first drafts are written.',
        status: 409,
      });
    }

    const completedAgents = Array.from(handle.r1CompletedAgents);
    if (completedAgents.length < 2) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Two drafts have to be ready before the others can be left out.',
        status: 409,
      });
    }

    const skippedAgents: ProviderId[] = [];
    handle.r1ProceededEarly = true;
    handle.degraded = true;

    for (const [agentId, ctrl] of handle.r1AgentControllers.entries()) {
      if (!handle.r1CompletedAgents.has(agentId)) {
        skippedAgents.push(agentId);
        ctrl.abort();
      }
    }

    if (skippedAgents.length > 0) {
      this.eventBus.publish({
        threadId: handle.threadId,
        runId,
        type: 'run.degraded',
        payload: {
          reason: 'proceed_early',
          completedAgents,
          skippedAgents,
          message: `${nameAgents(completedAgents)} go on without ${nameAgents(skippedAgents)}.`,
        },
      });
    }

    return { ok: true, completedAgents, skippedAgents };
  }

  /**
   * Steer Gate: queues a steer or interrupts an active run.
   * NEVER silently drops a late steer: if Round 1 already finished, automatically promotes
   * the steer to `appliedTo: 'synthesis'` (during R2) or `'next_round'` (during Synthesis or post-run).
   */
  async interject(
    runId: string,
    content: string,
    mode: 'steer' | 'interrupt',
  ): Promise<InterjectResult> {
    const run = this.repo.getRun(runId);
    if (!run) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    const trimmed = content.trim();
    if (!trimmed) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Write something first.',
        status: 400,
      });
    }

    const cleanContent = await this.guardNote(run, trimmed, { interjectionMode: mode });
    const handle = this.runInProgress(runId);

    if (mode === 'interrupt') {
      const message = this.saveNote(run, cleanContent);
      this.eventBus.publish({
        threadId: run.threadId,
        runId,
        type: 'steer.applied',
        payload: {
          messageId: message.id,
          content: cleanContent,
          appliedTo: 'interrupt',
        },
      });
      if (handle) {
        handle.stoppedByUser = true;
        handle.stopReason = 'user_interrupt';
        handle.abortController.abort();
      }
      return { message, appliedTo: 'interrupt' };
    }
    return this.queueNote(run, cleanContent, handle);
  }

  /** Runs the `before_turn` hook (secret-guard) on a note, which every agent of the run will read. */
  private async guardNote(
    run: RunRecord,
    note: string,
    metadata: Record<string, unknown>,
  ): Promise<string> {
    const hookRes = await this.hooks.runBeforeTurn({
      threadId: run.threadId,
      runId: run.id,
      prompt: note,
      mode: run.mode,
      quality: run.quality,
      selectedAgents: run.selectedAgents,
      metadata,
    });
    if (hookRes.action === 'veto') {
      throw new AppError({
        code: (hookRes.code as ErrorCode) ?? ERROR_CODES.VALIDATION_ERROR,
        message: hookRes.message,
        status: hookRes.status ?? 422,
        retryable: hookRes.retryable ?? false,
        actionHint: hookRes.actionHint,
      });
    }
    return hookRes.context.prompt;
  }

  private saveNote(run: RunRecord, content: string): MessageRecord {
    return this.repo.createMessage({
      threadId: run.threadId,
      runId: run.id,
      role: 'user',
      kind: 'interjection',
      content,
      status: 'completed',
    });
  }

  /** Saves a note and hands it to the next phase that can still use it. */
  private queueNote(run: RunRecord, content: string, handle?: ActiveRunHandle): InterjectResult {
    const message = this.saveNote(run, content);

    // Steer mode: determine exact target without ever silently dropping!
    // `appliedTo` names the next planned phase; every phase after it sees the note as well. A
    // revision or a re-run that comes first is only known later, and `steer.applied` names it.
    const steer: PendingSteer = { messageId: message.id, content };
    let appliedTo: SteerTarget;
    if (
      handle &&
      handle.mode === 'collaborate' &&
      (handle.phase === 'plan' || (handle.phase === 'specialists' && handle.waitingSubtasks > 0))
    ) {
      appliedTo = 'specialists';
      handle.pendingSpecialistSteers.push(steer);
    } else if (handle && handle.mode === 'collaborate' && handle.phase === 'specialists') {
      appliedTo = 'review';
      handle.pendingReviewSteers.push(steer);
    } else if (
      handle &&
      handle.mode === 'collaborate' &&
      (handle.phase === 'review' || handle.phase === 'revision')
    ) {
      appliedTo = 'converge';
      handle.pendingConvergeSteers.push(steer);
    } else if (handle && handle.phase === 'r1') {
      appliedTo = 'r2';
      handle.pendingR2Steers.push(steer);
    } else if (handle && handle.phase === 'r2') {
      appliedTo = 'synthesis';
      handle.pendingSynthesisSteers.push(steer);
    } else if (handle && handle.phase === 'relay' && handle.relayStepsLeft > 0) {
      appliedTo = 'next_step';
      handle.pendingRelaySteers.push(steer);
    } else if (!handle && run.mode === 'relay' && run.status === 'paused_on_error') {
      // The queued event below is what `resumeRelay` picks the note up from.
      appliedTo = 'next_step';
    } else {
      appliedTo = 'next_round';
      this.persistNextRoundSteer(run.id, steer, handle);
    }
    if (handle && appliedTo !== 'next_round') handle.userSteers.push(steer);

    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.id,
      type: 'steer.queued',
      payload: { messageId: message.id, content, appliedTo },
    });

    return { message, appliedTo };
  }

  /**
   * Retries a single assistant message card (optionally forcing API fallback via `forceApiFallback`).
   */
  async retryMessage(messageId: string, opts?: RetryMessageOptions): Promise<MessageRecord> {
    const existing = this.repo.getMessage(messageId);
    if (!existing || existing.role !== 'assistant' || !existing.agentId || !existing.runId) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer cannot be tried again.',
        status: 404,
      });
    }

    const run = this.repo.getRun(existing.runId);
    const thread = this.repo.getThread(existing.threadId);
    if (!run || !thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    const active = this.repo.getActiveRun(run.threadId);
    if (active) {
      throw new RunConflictError(active);
    }
    if (opts?.forceApiFallback && accessOf(run)?.machine) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'The paid API cannot use the workspace.',
        status: 409,
        problem: 'machine_not_together',
      });
    }
    this.assertBudgetFor(run, [existing.agentId], opts?.forceApiFallback);
    this.assertFolderFree(run.threadId, run.configSnapshot.access as RunAccessSnapshot | undefined);

    const controller = new AbortController();
    const copy = this.newCopy(run, controller.signal);
    const rebuilt = this.buildRetryTurn(existing, run, thread, copy);
    const releaseLock = this.holdBackgroundTurnLock(run);
    let scheduled = false;

    try {
      const guardPrompt = async (prompt: string): Promise<string> => {
        const hookResult = await this.hooks.runBeforeTurn({
          threadId: thread.id,
          runId: run.id,
          prompt,
          mode: run.mode,
          quality: run.quality,
          selectedAgents: run.selectedAgents,
          metadata: { retryOfMessageId: existing.id },
        });
        if (hookResult.action === 'veto') {
          throw new AppError({
            code: (hookResult.code as ErrorCode) ?? ERROR_CODES.VALIDATION_ERROR,
            message: hookResult.message,
            status: hookResult.status ?? 422,
            retryable: hookResult.retryable ?? false,
            actionHint: hookResult.actionHint,
          });
        }
        return hookResult.context.prompt;
      };
      const retryPrompt = await guardPrompt(rebuilt.prompt);
      const { fit } = rebuilt;

      this.assertThreadOpen(thread.id);
      this.takeProjectOfNow(run);

      const newMsg = this.repo.createMessage({
        threadId: thread.id,
        runId: run.id,
        roundId: existing.roundId,
        role: 'assistant',
        kind: existing.kind,
        agentId: existing.agentId,
        transportMode: opts?.forceApiFallback
          ? 'api'
          : this.adapters.getConfiguredTransport(existing.agentId),
        modelId: this.adapters.getCapabilities(existing.agentId).models[run.quality],
        stepRoleLabel: opts?.forceApiFallback ? 'API fallback' : existing.stepRoleLabel,
        status: 'streaming',
      });

      this.backgroundControllers.add(controller);

      const tracer = this.traceStore.createRunTracer(run.id, { threadId: thread.id });
      rebuilt.started?.(newMsg);
      const task = (async () => {
        try {
          const outcome = await this.streamMessageWithAdapter({
            runId: run.id,
            threadId: thread.id,
            roundId: existing.roundId,
            ...(rebuilt.round
              ? { roundIndex: rebuilt.round.roundIndex, roundKind: rebuilt.round.roundKind }
              : {}),
            message: newMsg,
            agentId: existing.agentId!,
            quality: run.quality,
            systemPrompt: rebuilt.systemPrompt,
            prompt: retryPrompt,
            ...(fit ? { fit: this.guardFit(fit) } : {}),
            sources: rebuilt.sources,
            adoptSources: rebuilt.adoptSources,
            attachments: rebuilt.attachments,
            verdictSchema: rebuilt.verdictSchema,
            transformVerdict: rebuilt.transformVerdict,
            completeAnswer: rebuilt.completeAnswer,
            signal: controller.signal,
            tracer,
            forceApiFallback: opts?.forceApiFallback,
            userInitiated: true,
            retriedFromMessageId: existing.id,
            copy,
            mayChange: rebuilt.mayChange,
            part: rebuilt.part,
          });
          await this.letGoOfMachine(run.id, controller.signal);
          await rebuilt.finished?.(outcome, {
            signal: controller.signal,
            tracer,
            guardPrompt,
            standIns: !opts?.forceApiFallback,
          });

          if (outcome.ok && (run.status === 'completed_degraded' || endedEarly(run.status))) {
            // One answer is enough for a run that had none; a whole run needs one from every agent
            if (run.mode === 'parallel') {
              const msgs = this.repo.listMessagesByRun(run.id);
              const completedAgents = new Set(
                msgs
                  .filter((m) => m.role === 'assistant' && m.status === 'completed' && m.agentId)
                  .map((m) => m.agentId!),
              );
              const allDone = run.selectedAgents.every((a) => completedAgents.has(a));
              if (allDone || run.status === 'failed') {
                if (copy.isOpen) await copy.end();
                this.repo.updateRunStatus(run.id, allDone ? 'completed' : 'completed_degraded', {
                  errorCode: null,
                  errorMessage: null,
                });
                this.publishRunSettled(run.id);
              }
            }
          }
        } finally {
          if (copy.isOpen) await copy.end();
          await this.letGoOfMachine(run.id, controller.signal);
          this.backgroundControllers.delete(controller);
          releaseLock({ announce: true });
        }
      })();

      this.trackBackgroundTask(task, { threadId: thread.id, controller, runId: run.id });
      scheduled = true;
      return newMsg;
    } finally {
      if (!scheduled) releaseLock();
    }
  }

  /**
   * Zero-waste escalation ("+ Ask [Missing Agent]"): runs ONLY the requested agent against
   * an existing run's prompt and appends its streamed card to the same run.
   */
  async addMissingAgent(runId: string, agentId: ProviderId): Promise<MessageRecord> {
    const run = this.repo.getRun(runId);
    if (!run) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    const thread = this.repo.getThread(run.threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    const active = this.repo.getActiveRun(run.threadId);
    if (active) {
      throw new RunConflictError(active);
    }
    this.assertBudgetFor(run, [agentId]);

    // Checked before the run counts as running again: a stop meanwhile would find nothing to stop.
    const usable = await this.adapters.isUsable(agentId);
    if (!usable.ok && (!usable.code || UNCONFIGURED_ERROR_CODES.has(usable.code))) {
      throw new AppError({
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message: usable.message ?? `Agent "${agentId}" is not configured or unavailable.`,
        status: 422,
        provider: agentId,
        actionHint: getActionHint(usable.code ?? ERROR_CODES.PROVIDER_UNAVAILABLE, agentId),
      });
    }
    this.assertThreadOpen(thread.id);
    const startedMeanwhile = this.repo.getActiveRun(run.threadId);
    if (startedMeanwhile) {
      throw new RunConflictError(startedMeanwhile);
    }

    const releaseLock = this.holdBackgroundTurnLock(this.repo.getRun(run.id) ?? run);
    let scheduled = false;

    try {
      const existingMsgs = this.repo.listMessagesByRun(runId);
      const alreadyCompleted = existingMsgs.some(
        (m) => m.role === 'assistant' && m.agentId === agentId && m.status === 'completed',
      );
      if (alreadyCompleted) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: `${agentName(agentId)} has already answered here.`,
          status: 409,
        });
      }

      const rounds = this.repo.listRounds(runId);
      const firstRoundId = rounds[0]?.id ?? null;

      const { systemPrompt, prompt, fit } = this.buildDirectTurn(run, thread, [agentId]);

      const newMsg = this.repo.createMessage({
        threadId: thread.id,
        runId: run.id,
        roundId: firstRoundId,
        role: 'assistant',
        kind: 'reply',
        agentId,
        transportMode: this.adapters.getConfiguredTransport(agentId),
        modelId: this.adapters.getCapabilities(agentId).models[run.quality],
        status: 'streaming',
      });

      const controller = new AbortController();
      const copy = this.newCopy(run, controller.signal);
      this.backgroundControllers.add(controller);

      const tracer = this.traceStore.createRunTracer(run.id, { threadId: thread.id });
      const task = (async () => {
        try {
          await this.streamMessageWithAdapter({
            runId: run.id,
            threadId: thread.id,
            roundId: firstRoundId,
            message: newMsg,
            agentId,
            quality: run.quality,
            systemPrompt: systemPrompt(agentId),
            prompt,
            fit,
            attachments: this.attachmentsOf(run),
            signal: controller.signal,
            tracer,
            userInitiated: true,
            copy,
          });
        } finally {
          if (copy.isOpen) await copy.end();
          await this.letGoOfMachine(run.id, controller.signal);
          this.backgroundControllers.delete(controller);
          releaseLock({ announce: true });
        }
      })();

      this.trackBackgroundTask(task, { threadId: thread.id, controller, runId: run.id });
      scheduled = true;
      return newMsg;
    } finally {
      if (!scheduled) releaseLock();
    }
  }

  /**
   * Zero-waste escalation ("Work It Out →"): promotes completed replies from a Parallel run
   * straight into Council Round 2 Cross-Critique + Moderator Synthesis (zero wasted R1 calls!).
   */
  async promoteParallelToCouncil(
    sourceRunId: string,
    councilConfigOverride?: Partial<CouncilConfig>,
  ): Promise<RunRecord> {
    const sourceRun = this.repo.getRun(sourceRunId);
    if (!sourceRun) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    if (sourceRun.mode !== 'parallel') {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'The agents can only work out answers they gave separately.',
        status: 400,
      });
    }

    const thread = this.repo.getThread(sourceRun.threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    const sourceMessages = this.repo.listMessagesByRun(sourceRunId);
    const latestReplyByAgent = new Map<ProviderId, MessageRecord>();
    for (const msg of sourceMessages) {
      if (
        msg.role === 'assistant' &&
        msg.kind === 'reply' &&
        msg.status === 'completed' &&
        msg.agentId &&
        msg.content.trim().length > 0
      ) {
        latestReplyByAgent.set(msg.agentId, msg);
      }
    }

    const r1Drafts: PeerDraftInput[] = Array.from(latestReplyByAgent.entries()).map(
      ([agentId, msg]) => ({
        agentId,
        content: msg.content,
        citations: msg.citations,
      }),
    );

    if (r1Drafts.length < 2) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Two finished answers are needed for this.',
        status: 422,
      });
    }

    const councilConfig = CouncilConfigSchema.parse({
      ...thread.councilConfig,
      ...(councilConfigOverride ?? {}),
    });
    const selectedAgents = r1Drafts.map((d) => d.agentId);
    const moderatorAgent = this.resolveInitialModerator(councilConfig, selectedAgents);

    const active = this.repo.getActiveRun(sourceRun.threadId);
    if (active) {
      throw new RunConflictError(active);
    }
    this.assertBudgetFor(sourceRun, sourceRun.selectedAgents);

    const triggerMsg = sourceRun.triggerMsgId ? this.repo.getMessage(sourceRun.triggerMsgId) : undefined;
    const triggerPrompt = triggerMsg?.content ?? '';
    const extras = storedExtras(extrasToRepeat(sourceRun));

    const { run } = this.repo.createRun({
      threadId: thread.id,
      triggerMsgId: sourceRun.triggerMsgId,
      mode: 'council',
      quality: sourceRun.quality,
      selectedAgents,
      moderatorAgent,
      configSnapshot: {
        councilConfig,
        promotedFromRunId: sourceRun.id,
        promptBundleHash: PROMPT_BUNDLE_HASH,
        ...this.accessFacts(thread.id, selectedAgents, undefined, extras?.ceiling),
        ...this.linkedFacts(selectedAgents, sourceRun.quality),
        ...(sourceRun.configSnapshot.team ? { team: sourceRun.configSnapshot.team } : {}),
        ...(extras ? { extras } : {}),
      },
      promptBundleVersion: PROMPT_BUNDLE_VERSION,
      status: 'running',
      serverBootId: this.serverBootId,
      forkedFromRunId: sourceRun.id,
    });

    this.eventBus.publish({
      threadId: thread.id,
      runId: run.id,
      type: 'run.started',
      payload: {
        run,
        promotedFromRunId: sourceRun.id,
        userMessage: triggerMsg ?? null,
        promptMessage: triggerMsg ?? null,
      },
    });

    const mix = this.mixNotice(run);
    if (mix) this.publishNotice({ threadId: thread.id, runId: run.id }, mix);

    this.copyParallelRepliesAsRound1(run, r1Drafts, latestReplyByAgent);

    const handle = this.createRunHandle({
      run,
      councilConfig,
      relayConfig: [],
      triggerPrompt,
    });

    handle.completion = this.executePromotedCouncil(handle, r1Drafts);
    return run;
  }

  /**
   * Launches an additional rebuttal round (+1 Round) + fresh Moderator Synthesis on a Council run.
   */
  async runAnotherRound(runId: string, steerPrompt?: string): Promise<RunRecord> {
    const run = this.repo.getRun(runId);
    if (!run) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    if (run.mode !== 'council') {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'One more round is only possible after Work It Out.',
        status: 400,
      });
    }

    const active = this.repo.getActiveRun(run.threadId);
    if (active) {
      throw new RunConflictError(active);
    }
    this.assertBudgetFor(run, run.selectedAgents);

    const thread = this.repo.getThread(run.threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    let extraSteer: PendingSteer | null = null;
    if (steerPrompt && steerPrompt.trim().length > 0) {
      const hookRes = await this.hooks.runBeforeTurn({
        threadId: run.threadId,
        runId: run.id,
        prompt: steerPrompt.trim(),
        mode: run.mode,
        quality: run.quality,
        selectedAgents: run.selectedAgents,
      });
      if (hookRes.action === 'veto') {
        throw new AppError({
          code: (hookRes.code as ErrorCode) ?? ERROR_CODES.VALIDATION_ERROR,
          message: hookRes.message,
          status: hookRes.status ?? 422,
          retryable: hookRes.retryable ?? false,
          actionHint: hookRes.actionHint,
        });
      }
      const msg = this.repo.createMessage({
        threadId: run.threadId,
        runId: run.id,
        role: 'user',
        kind: 'interjection',
        content: hookRes.context.prompt,
        status: 'completed',
      });
      extraSteer = { messageId: msg.id, content: hookRes.context.prompt };
    }

    const history = this.loadCouncilHistory(run.id);
    const drafts = history.answers;
    if (drafts.length < 2) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Two finished drafts are needed for another round.',
        status: 422,
      });
    }

    const councilConfig = CouncilConfigSchema.parse(
      (run.configSnapshot.councilConfig as Partial<CouncilConfig> | undefined) ??
        thread.councilConfig,
    );

    const updated = this.repo.updateRunStatus(run.id, 'running', {
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
    })!;
    this.announceWorkingAgain(updated);

    const triggerMsg = run.triggerMsgId ? this.repo.getMessage(run.triggerMsgId) : undefined;
    const triggerPrompt = triggerMsg?.content ?? '';

    const handle = this.createRunHandle({
      run: updated,
      councilConfig,
      relayConfig: [],
      triggerPrompt,
    });
    if (extraSteer) {
      handle.pendingR2Steers.push(extraSteer);
    }
    handle.pendingR2Steers.push(...this.takePersistedNextRoundSteers(run.id, handle));
    if (extraSteer) {
      // Shows the note on every open page. Only now, because a queued note would be taken a second time.
      const { messageId, content } = extraSteer;
      this.eventBus.publish({
        threadId: run.threadId,
        runId: run.id,
        type: 'steer.queued',
        payload: { messageId, content, appliedTo: 'r2' },
      });
    }

    const rounds = this.repo.listRounds(run.id);
    const nextRoundIndex = (rounds[rounds.length - 1]?.roundIndex ?? run.currentRound) + 1;

    handle.completion = this.executeAdditionalCouncilRound(
      handle,
      drafts,
      { critiques: history.critiques, synthesis: history.synthesis?.content ?? null },
      nextRoundIndex,
    );
    return updated;
  }

  /**
   * Manual Moderator Synthesis recovery (Step 3 fallback): runs synthesis on preserved
   * R1 + R2 drafts with an optional explicit moderator override.
   */
  async synthesize(runId: string, moderator?: ProviderId): Promise<RunRecord> {
    const run = this.repo.getRun(runId);
    if (!run) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    if (run.mode !== 'council') {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'This is only possible after Work It Out.',
        status: 400,
      });
    }

    const active = this.repo.getActiveRun(run.threadId);
    if (active) {
      throw new RunConflictError(active);
    }
    this.assertBudgetFor(run, run.selectedAgents);

    const thread = this.repo.getThread(run.threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    const history = this.loadCouncilHistory(run.id);
    const r1Drafts = history.answers;
    const r2Critiques = history.critiques;
    const previousSynthesis = challengedSynthesis(history);

    if (r1Drafts.length === 0 && r2Critiques.length === 0) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'There is no finished draft to write the answer from.',
        status: 422,
      });
    }

    const councilConfig = CouncilConfigSchema.parse({
      ...((run.configSnapshot.councilConfig as Partial<CouncilConfig> | undefined) ??
        thread.councilConfig),
      ...(moderator ? { moderator } : {}),
    });

    const updated = this.repo.updateRunStatus(run.id, 'running', {
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
      ...(moderator ? { moderatorAgent: moderator } : {}),
    })!;
    this.announceWorkingAgain(updated);

    const triggerMsg = run.triggerMsgId ? this.repo.getMessage(run.triggerMsgId) : undefined;
    const triggerPrompt = triggerMsg?.content ?? '';

    const handle = this.createRunHandle({
      run: updated,
      councilConfig,
      relayConfig: [],
      triggerPrompt,
    });

    const rounds = this.repo.listRounds(run.id);
    const nextRoundIndex = (rounds[rounds.length - 1]?.roundIndex ?? run.currentRound) + 1;

    handle.pendingSynthesisSteers.push(...this.takePersistedNextRoundSteers(run.id, handle));

    handle.completion = this.executeManualSynthesis(
      handle,
      r1Drafts,
      r2Critiques,
      nextRoundIndex,
      previousSynthesis,
    );
    return updated;
  }

  /**
   * Resumes a Relay run in `paused_on_error` state by either retrying the failed step
   * or skipping it (noting the skipped step in subsequent handoff prompts). A Relay that ended
   * early goes on after its last finished step. `withoutProject`: from here on the project of the conversation does not go in.
   */
  async resumeRelay(runId: string, action: 'retry' | 'skip', { withoutProject }: Pick<AccessChoice, 'withoutProject'> = {}): Promise<RunRecord> {
    const run = this.repo.getRun(runId);
    if (!run) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }

    const paused = run.mode === 'relay' && run.status === 'paused_on_error';
    if (!paused && !(action === 'retry' && this.canGoOn(run))) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message:
          run.mode === 'relay' && run.status === 'running'
            ? 'The agents are already going on with this.'
            : 'There is no step that waits for you here any more.',
        status: 409,
      });
    }

    const active = this.repo.getActiveRun(run.threadId);
    if (active && active.id !== run.id) {
      throw new RunConflictError(active);
    }
    this.assertBudgetFor(run, run.selectedAgents);

    const thread = this.repo.getThread(run.threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    const pausedState = this.relayStateOf(run);

    this.takeProjectOfNow(run, { withoutProject });
    const updated = this.repo.updateRunStatus(run.id, 'running', {
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
    })!;
    this.announceWorkingAgain(updated);

    const handle = this.createRunHandle({
      run: updated,
      councilConfig: thread.councilConfig,
      relayConfig: pausedState.relayConfig,
      triggerPrompt: pausedState.triggerPrompt,
      userInitiatedAgent:
        action === 'retry'
          ? (pausedState.relayConfig[pausedState.failedStepIndex]?.agentId ?? null)
          : null,
      noAutoApi: run.configSnapshot.noAutoApi === true,
    });
    handle.pendingRelaySteers.push(...this.takePersistedNextRoundSteers(run.id, handle));

    const startIndex =
      action === 'skip' ? pausedState.failedStepIndex + 1 : pausedState.failedStepIndex;
    const skippedSteps = [...pausedState.skippedSteps];

    if (action === 'skip') {
      const skippedStep = pausedState.relayConfig[pausedState.failedStepIndex];
      if (skippedStep) {
        skippedSteps.push({
          stepIndex: pausedState.failedStepIndex + 1,
          role: skippedStep.role,
          agentId: skippedStep.agentId,
        });
        handle.degraded = true;
        this.eventBus.publish({
          threadId: run.threadId,
          runId: run.id,
          type: 'run.degraded',
          payload: {
            reason: 'relay_step_skipped',
            skippedStepIndex: pausedState.failedStepIndex + 1,
            skippedAgentId: skippedStep.agentId,
            skippedRole: skippedStep.role,
          },
        });
      }
    }

    handle.completion = this.runWithLifecycle(handle, async () => {
      await this.executeRelaySteps(handle, startIndex, [...pausedState.completedSteps], skippedSteps);
    });

    return updated;
  }

  /** An open page only shows that agents work, and a way to stop them, for a run it was told about. */
  private announceWorkingAgain(run: RunRecord): void {
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.id,
      type: 'run.started',
      payload: { run },
    });
  }

  /**
   * Resolves a Decision Card option in SQLite, broadcasts `decision.resolved` over SSE,
   * and executes the option's configured action (`followup`, `another_round`, or `apply_brief`).
   */
  async resolveDecision(
    threadId: string,
    messageId: string,
    optionId: string,
  ): Promise<ResolveDecisionResult> {
    const thread = this.repo.getThread(threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    const msg = this.repo.getMessage(messageId);
    if (!msg || msg.threadId !== threadId) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This question is no longer there.',
        status: 404,
      });
    }

    const existingVerdict = parseSynthesisVerdictSafe(msg.parsedVerdictJson);
    const existingOption = existingVerdict?.decision_card?.options.find((o) => o.id === optionId);
    if (!existingOption) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'This choice is no longer there.',
        status: 400,
      });
    }

    // One choice per card, also when two devices tap at the same time.
    const earlier = existingVerdict?.decision_card?.resolvedLabel;
    if (existingVerdict?.decision_card?.resolvedOptionId || this.decisionsInProgress.has(messageId)) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: earlier
          ? `This was already decided: ${earlier}.`
          : 'This decision is already being carried out.',
        status: 409,
      });
    }

    this.decisionsInProgress.add(messageId);
    try {
      return await this.carryOutDecision(thread, msg, existingOption, existingVerdict?.brief_patch);
    } finally {
      this.decisionsInProgress.delete(messageId);
    }
  }

  /** Does what the option says first and records the choice after, so a failure leaves the card open. */
  private async carryOutDecision(
    thread: ThreadRecord,
    msg: MessageRecord,
    option: DecisionOption,
    briefPatch: string | undefined,
  ): Promise<ResolveDecisionResult> {
    const mode = msg.runId ? this.repo.getRun(msg.runId)?.mode : undefined;
    const effect = decisionEffect(option, briefPatch, mode);
    if (effect.kind === 'brief') {
      const briefMd = this.extendedBrief(thread, effect.text);
      const resolved = this.recordDecision(msg, option);
      if (briefMd !== thread.briefMd) {
        this.repo.updateBrief(thread.id, briefMd);
        this.eventBus.publish({
          threadId: thread.id,
          runId: msg.runId,
          type: 'brief.updated',
          payload: { threadId: thread.id, briefMd, sourceMessageId: msg.id },
        });
      }
      return { ...resolved, action: 'apply_brief', briefMd, previousBriefMd: thread.briefMd };
    }

    if (effect.kind === 'round') {
      const triggeredRun = await this.runAnotherRound(msg.runId!, effect.text);
      return { ...this.recordDecision(msg, option), action: 'another_round', triggeredRun };
    }

    const started = await this.startRun({ threadId: thread.id, content: effect.text });
    return { ...this.recordDecision(msg, option), action: 'followup', triggeredRun: started.run };
  }

  private recordDecision(
    msg: MessageRecord,
    option: DecisionOption,
  ): Pick<ResolveDecisionResult, 'message' | 'decisionCard'> {
    const resolved = this.repo.resolveDecisionCard(msg.id, option.id);
    if (!resolved) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This question is no longer there.',
        status: 404,
      });
    }
    this.eventBus.publish({
      threadId: msg.threadId,
      runId: msg.runId,
      type: 'decision.resolved',
      payload: {
        messageId: msg.id,
        optionId: option.id,
        label: option.label,
        action: option.action,
        decisionCard: resolved.decisionCard,
      },
    });
    return resolved;
  }

  /**
   * The room brief with a model's text added whole, or as it was when it already has that text. It
   * goes to every agent from then on.
   */
  private extendedBrief(thread: ThreadRecord, added: string): string {
    if (briefHas(thread.briefMd, added)) return thread.briefMd;
    const brief = thread.briefMd.trim();
    const next = brief ? `${brief}\n\n${added}` : added;
    if (added.length > BRIEF_PATCH_MAX_CHARS || next.length > ROOM_BRIEF_MAX_CHARS) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message:
          added.length > BRIEF_PATCH_MAX_CHARS
            ? `The agents want to add ${added.length} characters to the Room Brief, and ${BRIEF_PATCH_MAX_CHARS} is the most at once. Write down the important part in the Room Brief yourself.`
            : 'The Room Brief is full. Shorten it first, then choose this again.',
        status: 422,
      });
    }
    return applySecretGuardToStoredText(next, this.config.secretGuardMode).text;
  }

  /**
   * Deletes a thread. Its active run and background work (card retry, added agent, title,
   * compaction) are stopped first, for at most `THREAD_DELETE_SETTLE_MS`. Work that outlasts that
   * wait ends on its own; whatever it still publishes or saves no longer has a thread and is dropped.
   *
   * Resolves to false when the thread does not exist. Overlapping calls share one result.
   */
  deleteThread(threadId: string): Promise<boolean> {
    const inFlight = this.threadDeletions.get(threadId);
    if (inFlight) return inFlight;

    const deletion = (async () => {
      this.changes.assertMayDelete(threadId);
      await this.stopThreadWork(threadId);
      this.changes.assertMayDelete(threadId);
      // Only once nothing refuses the deletion any more, or a conversation that stays could not be found.
      await removeFromSearch(this.repo.db, threadId);
      this.changes.assertMayDelete(threadId);
      const isDeleted = this.repo.deleteThread(threadId);
      if (isDeleted) void this.takeMachineAlong(threadId);
      return isDeleted;
    })().finally(() => {
      this.threadDeletions.delete(threadId);
    });
    this.threadDeletions.set(threadId, deletion);
    return deletion;
  }

  /** True from the moment a conversation is being deleted. Nothing new may begin in it then. */
  isDeleting(threadId: string): boolean {
    return this.threadDeletions.has(threadId);
  }

  private async stopThreadWork(threadId: string): Promise<void> {
    // During shutdown everything has already been told to stop and the database closes soon.
    const deadline = Date.now() + (this.shuttingDown ? 0 : THREAD_DELETE_SETTLE_MS);
    const awaited = new Set<Promise<void>>();

    // Repeats because a run that is just finishing can still schedule a title or compaction.
    while (true) {
      const pending: Promise<void>[] = [];
      for (const handle of this.activeRuns.values()) {
        if (handle.threadId !== threadId) continue;
        handle.stoppedByUser = true;
        handle.stopReason = 'thread_deleted';
        handle.abortController.abort();
        pending.push(handle.completion);
      }
      for (const [task, work] of this.backgroundTasks) {
        if (work.threadId !== threadId) continue;
        work.controller.abort();
        pending.push(task);
      }

      const fresh = pending.filter((p) => !awaited.has(p));
      const remainingMs = deadline - Date.now();
      if (fresh.length === 0 || remainingMs <= 0) return;
      for (const p of fresh) awaited.add(p);

      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
        }),
      ]);
      clearTimeout(timer);
    }
  }

  /** Guards writes that follow an `await`, during which the thread may have been deleted. */
  private assertThreadOpen(threadId: string): void {
    if (!this.threadDeletions.has(threadId) && this.repo.threadExists(threadId)) return;
    throw new AppError({
      code: ERROR_CODES.NOT_FOUND,
      message: 'This conversation is no longer there.',
      status: 404,
    });
  }

  /**
   * Graceful shutdown: aborts all active runs and background tasks, waits briefly for
   * clean teardown, and flushes/disposes the event bus.
   */
  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;

    for (const handle of this.activeRuns.values()) {
      handle.stoppedByUser = true;
      handle.stopReason = 'server_shutdown';
      handle.abortController.abort();
    }

    for (const ctrl of this.backgroundControllers) {
      ctrl.abort();
    }

    const pending = [
      ...Array.from(this.activeRuns.values()).map((h) => h.completion),
      ...Array.from(this.backgroundTasks.keys()),
      ...Array.from(this.threadDeletions.values()),
    ];

    if (pending.length > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => setTimeout(resolve, 5000)),
      ]);
    }

    this.eventBus.flush();
    this.eventBus.dispose();
  }

  // ===========================================================================
  // Internal Execution Flows
  // ===========================================================================

  private createRunHandle(opts: {
    run: RunRecord;
    councilConfig: CouncilConfig;
    relayConfig: RelayStepConfig[];
    triggerPrompt: string;
    attachments?: AttachmentRecord[];
    priorAnswerContext?: string | null;
    routeDecision?: RouteDecision | null;
    userInitiatedAgent?: ProviderId | null;
    noAutoApi?: boolean;
  }): ActiveRunHandle {
    const tracer = this.traceStore.createRunTracer(opts.run.id, {
      threadId: opts.run.threadId,
    });
    const abortController = new AbortController();
    const handle: ActiveRunHandle = {
      runId: opts.run.id,
      threadId: opts.run.threadId,
      mode: opts.run.mode,
      quality: opts.run.quality,
      selectedAgents: [...opts.run.selectedAgents],
      councilConfig: opts.councilConfig,
      relayConfig: [...opts.relayConfig],
      triggerPrompt: opts.triggerPrompt,
      attachments: opts.attachments ?? this.attachmentsOf(opts.run),
      abortController,
      messageAbortControllers: new Map(),
      r1AgentControllers: new Map(),
      r1CompletedAgents: new Set(),
      tracer,
      startedAt: opts.run.startedAt,
      phase:
        opts.run.mode === 'council' ? 'r1' : opts.run.mode === 'collaborate' ? 'plan' : opts.run.mode,
      r1ProceededEarly: false,
      stoppedByUser: false,
      degraded: false,
      runCostUsd: 0,
      needsCompaction: false,
      pendingR2Steers: [],
      pendingSynthesisSteers: [],
      pendingNextRoundSteers: [],
      pendingSpecialistSteers: [],
      pendingReviewSteers: [],
      pendingConvergeSteers: [],
      pendingRelaySteers: [],
      userSteers: this.loadRunSteers(opts.run.id),
      waitingSubtasks: 0,
      relayStepsLeft: 0,
      planWait: null,
      planOutcome: null,
      settled: false,
      team: null,
      priorAnswerContext: opts.priorAnswerContext ?? null,
      routeDecision: opts.routeDecision ?? null,
      userInitiatedAgent: opts.userInitiatedAgent ?? null,
      noAutoApi: opts.noAutoApi ?? false,
      copy: this.newCopy(opts.run, abortController.signal),
      completion: Promise.resolve(),
    };

    this.activeRuns.set(opts.run.id, handle);
    return handle;
  }

  private newCopy(run: RunRecord, signal: AbortSignal): RunCopy {
    return new RunCopy({
      service: this.changes,
      runId: run.id,
      threadId: run.threadId,
      snapshot: run.configSnapshot.access as RunAccessSnapshot | undefined,
      getProject: (id) => this.repo.getProject(id),
      signal,
      tell: (message) => this.publishNotice({ runId: run.id, threadId: run.threadId }, message),
      logger: this.logger,
    });
  }

  /** Makes the copy before a prompt says what the agents can do with it. */
  private async openCopyFor(handle: ActiveRunHandle, agents: readonly ProviderId[]): Promise<void> {
    if (!handle.copy.isOn || !agents.some((id) => this.usesFolder(handle.runId, id))) return;
    // A stopped run is ended by whoever goes on with it.
    await untilStopped(handle.copy.open(), handle.abortController.signal).catch(() => {});
  }

  /** Never rejects: nothing awaits `handle.completion` while a run is simply left to finish. */
  private async runWithLifecycle(
    handle: ActiveRunHandle,
    body: () => Promise<void>,
  ): Promise<void> {
    try {
      handle.tracer.emit('run.start', {
        attributes: {
          mode: handle.mode,
          quality: handle.quality,
          agents: handle.selectedAgents.join(','),
          promptBundleVersion: PROMPT_BUNDLE_VERSION,
        },
      });
      await body();
    } catch (err) {
      await this.failRun(handle, err);
    } finally {
      if (handle.copy.isOpen) await handle.copy.end();
      await this.endMachineOf(handle);
      this.persistHandleNextRoundSteers(handle);
      handle.phase = 'done';
      // The same run may have been started again while its notifications were sent.
      if (this.activeRuns.get(handle.runId) === handle) this.activeRuns.delete(handle.runId);
      this.eventBus.flush();
    }
  }

  private async failRun(handle: ActiveRunHandle, err: unknown): Promise<void> {
    try {
      if (handle.copy.isOpen) await handle.copy.end();
      await this.endMachineOf(handle);
      if (this.isThreadGone(handle.threadId)) {
        this.logger.debug('run_ended_after_thread_deleted', {
          runId: handle.runId,
          threadId: handle.threadId,
        });
        return;
      }

      const errorCode = err instanceof AppError ? err.code : ERROR_CODES.INTERNAL_ERROR;
      const errorMessage = err instanceof Error ? err.message : String(err);

      this.logger.error('Unhandled error in orchestration run', {
        runId: handle.runId,
        threadId: handle.threadId,
        errorCode,
        errorMessage,
      });

      this.finalizeRun(handle, 'failed', { errorCode, errorMessage });
      await this.hooks.emitOnError({
        runId: handle.runId,
        threadId: handle.threadId,
        code: errorCode,
        message: errorMessage,
        cause: err,
        timestamp: Date.now(),
      });
    } catch (finalizeErr) {
      this.logger.error('Failed to record a failed orchestration run', {
        runId: handle.runId,
        threadId: handle.threadId,
        error: finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr),
      });
    }
  }

  /** Tells expected errors of leftover work apart from real ones; false if the database cannot say. */
  private isThreadGone(threadId: string): boolean {
    try {
      return this.repo.db.isClosed || !this.repo.threadExists(threadId);
    } catch {
      return false;
    }
  }

  private async executeRun(handle: ActiveRunHandle): Promise<void> {
    await this.runWithLifecycle(handle, async () => {
      if (handle.mode === 'parallel') {
        await this.executeParallel(handle);
      } else if (handle.mode === 'council') {
        await this.executeCouncil(handle);
      } else if (handle.mode === 'collaborate') {
        await this.executeCollaborate(handle);
      } else {
        await this.executeRelaySteps(handle, 0, [], []);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Mode 1: Parallel
  // ---------------------------------------------------------------------------

  private async failIfThreadMissing(handle: ActiveRunHandle): Promise<boolean> {
    if (this.repo.getThread(handle.threadId)) return false;
    if (this.repo.getRun(handle.runId)) {
      const aborted = handle.abortController.signal.aborted;
      await this.finalizeRunAndPostProcess(handle, aborted ? 'aborted' : 'failed', {
        errorCode: aborted ? ERROR_CODES.RUN_ABORTED : ERROR_CODES.NOT_FOUND,
        errorMessage: aborted ? (handle.stopReason ?? 'You stopped it.') : 'This conversation is no longer there.',
      });
    }
    return true;
  }

  /** Gives the question to another agent when the one Auto chose is at its limit and wrote nothing. */
  private async replaceAgentAtLimit(
    handle: ActiveRunHandle,
    outcomes: readonly AgentStreamOutcome[],
  ): Promise<ProviderId | null> {
    const [only, another] = outcomes;
    const route = handle.routeDecision;
    if (!route || !only || another || only.ok || only.rawText.trim()) return null;
    if (!LIMIT_ERROR_CODES.has(only.errorCode ?? '')) return null;

    const { agentId } = only;
    const access = this.repo.getRun(handle.runId)?.configSnapshot.access as RunAccessSnapshot | undefined;
    const mayUse = (id: ProviderId) => this.accessIfChosen(handle.runId, id);
    const standIn = await pickStandIn({ config: this.config, repo: this.repo, adapters: this.adapters }, route, {
      prompt: handle.triggerPrompt,
      hasAttachments: Boolean(handle.attachments?.length) && !access?.machine,
      hasSameAccess: (id) => canDoWorkOf(mayUse(id), mayUse(agentId)),
      onlySame: access?.machine !== undefined,
      prefer: this.adapters.ids().filter((id) => mayUse(id).changes || (mayUse(id).machine && this.maySuggest(id, access?.machine?.project))),
    });
    const run = this.repo.getRun(handle.runId);
    if (!standIn || !run || handle.abortController.signal.aborted) return null;

    const untilMs = only.resetsAtMs ?? this.adapters.peekCircuit?.(agentId).untilMs;
    const routing: RouteDecision = {
      ...route,
      agents: [standIn],
      provider: standIn,
      insteadOf: { agent: agentId, why: 'limit', ...(untilMs ? { untilMs } : {}) },
    };
    const updated = this.repo.updateRunAgents(run.id, [standIn], {
      ...run.configSnapshot,
      ...(access ? { access: { ...access, agents: { ...access.agents, [standIn]: mayUse(standIn) } } } : {}),
      routing,
      ...(readRemember(run) ? { remember: whoPoints([standIn], (id) => this.adapters.roomOf(id, handle.quality)) ?? undefined } : {}),
    });
    if (!updated) return null;
    handle.selectedAgents = [standIn];
    handle.routeDecision = routing;
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'run.routed',
      payload: { routeDecision: routing, run: updated },
    });
    const mix = this.mixNotice(updated);
    if (mix && mix !== this.mixNotice(run)) this.publishNotice(handle, mix);
    return standIn;
  }

  private async executeParallel(handle: ActiveRunHandle): Promise<void> {
    handle.phase = 'parallel';
    if (await this.failIfThreadMissing(handle)) return;
    const thread = this.repo.getThread(handle.threadId)!;

    const round = this.repo.createRound({
      runId: handle.runId,
      roundIndex: 1,
      roundKind: 'direct',
      status: 'running',
    });
    this.repo.updateRunStatus(handle.runId, 'running', { currentRound: 1 });
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.started',
      payload: { round },
    });

    const roundSpan = handle.tracer.startSpan('round.start', {
      attributes: { roundIndex: 1, roundKind: 'direct' },
    });

    const buildTurn = () => this.buildDirectTurn(this.repo.getRun(handle.runId)!, thread, handle.selectedAgents);
    let turn = buildTurn();
    handle.needsCompaction = turn.needsCompaction;

    const ask = async (agentId: ProviderId, neverPaid = false) => {
      const msg = this.repo.createMessage({
        threadId: handle.threadId,
        runId: handle.runId,
        roundId: round.id,
        role: 'assistant',
        kind: 'reply',
        agentId,
        transportMode: this.adapters.getConfiguredTransport(agentId),
        modelId: this.adapters.getCapabilities(agentId).models[handle.quality],
        status: 'streaming',
      });

      return this.streamMessageWithAdapter({
        handle,
        runId: handle.runId,
        threadId: handle.threadId,
        roundId: round.id,
        roundIndex: 1,
        roundKind: 'direct',
        message: msg,
        agentId,
        quality: handle.quality,
        systemPrompt: turn.systemPrompt(agentId),
        prompt: turn.prompt,
        fit: turn.fit,
        attachments: handle.attachments,
        signal: handle.abortController.signal,
        tracer: handle.tracer,
        neverPaid,
        // Several answers at once would all change the same files in their own way.
        mayChange: handle.selectedAgents.length === 1,
      });
    };

    let outcomes = await Promise.all(handle.selectedAgents.map((agentId) => ask(agentId)));
    const standIn = await this.replaceAgentAtLimit(handle, outcomes);
    if (standIn) {
      // It may take in less than the first one.
      turn = buildTurn();
      outcomes = [await ask(standIn, true)];
    }

    const succeeded = outcomes.filter((o) => o.ok);
    const failed = outcomes.filter((o) => !o.ok);

    await this.runAfterRoundHook(handle, 1, 'direct', outcomes);

    const roundStatus = handle.abortController.signal.aborted
      ? 'aborted'
      : succeeded.length > 0
        ? 'completed'
        : 'failed';
    this.repo.updateRoundStatus(round.id, roundStatus);
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.completed',
      payload: {
        roundId: round.id,
        roundIndex: 1,
        roundKind: 'direct',
        status: roundStatus,
        succeededAgents: succeeded.map((o) => o.agentId),
        failedAgents: failed.map((o) => o.agentId),
      },
    });
    roundSpan.end({ status: roundStatus === 'failed' ? 'error' : 'ok' });

    if (handle.abortController.signal.aborted) {
      await this.finalizeRunAndPostProcess(handle, 'aborted', {
        errorCode: ERROR_CODES.RUN_ABORTED,
        errorMessage: handle.stopReason ?? 'You stopped it.',
      });
      return;
    }

    if (succeeded.length === 0) {
      const firstErr = failed[0];
      await this.finalizeRunAndPostProcess(handle, 'failed', {
        errorCode: firstErr?.errorCode ?? ERROR_CODES.PROVIDER_UNAVAILABLE,
        errorMessage: firstErr?.errorMessage ?? 'None of the agents could answer.',
      });
      return;
    }

    const finalStatus = failed.length > 0 ? 'completed_degraded' : 'completed';
    await this.finalizeRunAndPostProcess(handle, finalStatus, {
      assistantSample: succeeded[0]?.cleanText,
    });
  }

  // ---------------------------------------------------------------------------
  // Mode 2: Council
  // ---------------------------------------------------------------------------

  private async executeCouncil(handle: ActiveRunHandle): Promise<void> {
    // Smart 1-agent downgrade to direct reply
    if (handle.selectedAgents.length === 1) {
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'run.notice',
        payload: {
          kind: 'single_agent_downgrade',
          message: `Only ${nameAgents(handle.selectedAgents)} takes part, so it answers alone.`,
        },
      });
      await this.executeParallel(handle);
      return;
    }

    if (await this.failIfThreadMissing(handle)) return;
    const thread = this.repo.getThread(handle.threadId)!;

    // --- Round 1: Isolated Independent Drafts ---
    handle.phase = 'r1';
    const r1Round = this.repo.createRound({
      runId: handle.runId,
      roundIndex: 1,
      roundKind: 'independent',
      status: 'running',
    });
    this.repo.updateRunStatus(handle.runId, 'running', { currentRound: 1 });
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.started',
      payload: { round: r1Round },
    });

    const r1Span = handle.tracer.startSpan('round.start', {
      attributes: { roundIndex: 1, roundKind: 'independent' },
    });

    const { lens } = handle.councilConfig;
    const turn = this.buildDirectTurn(this.repo.getRun(handle.runId)!, thread, handle.selectedAgents, (agentId) =>
      buildCouncilRound1SystemPrompt({ lens, agentId, quality: handle.quality }),
    );
    handle.needsCompaction = turn.needsCompaction;

    const r1Outcomes = await Promise.all(
      handle.selectedAgents.map(async (agentId) => {
        const msg = this.repo.createMessage({
          threadId: handle.threadId,
          runId: handle.runId,
          roundId: r1Round.id,
          role: 'assistant',
          kind: 'reply',
          agentId,
          transportMode: this.adapters.getConfiguredTransport(agentId),
          modelId: this.adapters.getCapabilities(agentId).models[handle.quality],
          status: 'streaming',
        });

        // Dedicated R1 agent controller so `proceedEarly` can abort stragglers cleanly
        const r1AgentCtrl = new AbortController();
        handle.r1AgentControllers.set(agentId, r1AgentCtrl);
        const onRunAbort = () => r1AgentCtrl.abort();
        handle.abortController.signal.addEventListener('abort', onRunAbort, { once: true });

        try {
          const outcome = await this.streamMessageWithAdapter({
            handle,
            runId: handle.runId,
            threadId: handle.threadId,
            roundId: r1Round.id,
            roundIndex: 1,
            roundKind: 'independent',
            message: msg,
            agentId,
            quality: handle.quality,
            systemPrompt: turn.systemPrompt(agentId),
            prompt: turn.prompt,
            fit: turn.fit,
            attachments: handle.attachments,
            signal: r1AgentCtrl.signal,
            tracer: handle.tracer,
          });

          if (outcome.ok && outcome.cleanText.trim().length > 0) {
            handle.r1CompletedAgents.add(agentId);
          }
          return outcome;
        } finally {
          handle.abortController.signal.removeEventListener('abort', onRunAbort);
          handle.r1AgentControllers.delete(agentId);
        }
      }),
    );

    const succeededR1 = r1Outcomes.filter((o) => o.ok && o.cleanText.trim().length > 0);
    const failedR1 = r1Outcomes.filter((o) => !o.ok || o.cleanText.trim().length === 0);

    await this.runAfterRoundHook(handle, 1, 'independent', r1Outcomes);

    const r1Status = handle.abortController.signal.aborted
      ? 'aborted'
      : succeededR1.length > 0
        ? 'completed'
        : 'failed';
    this.repo.updateRoundStatus(r1Round.id, r1Status);
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.completed',
      payload: {
        roundId: r1Round.id,
        roundIndex: 1,
        roundKind: 'independent',
        status: r1Status,
        succeededAgents: succeededR1.map((o) => o.agentId),
        failedAgents: failedR1.map((o) => o.agentId),
      },
    });
    r1Span.end({ status: r1Status === 'failed' ? 'error' : 'ok' });

    // Root run aborted -> stop immediately
    if (handle.abortController.signal.aborted) {
      await this.finalizeRunAndPostProcess(handle, 'aborted', {
        errorCode: ERROR_CODES.RUN_ABORTED,
        errorMessage: handle.stopReason ?? 'You stopped it.',
      });
      return;
    }

    // Explicit R1 partial failure matrix:
    // - All fail -> `failed`
    if (succeededR1.length === 0) {
      const firstErr = failedR1[0];
      await this.finalizeRunAndPostProcess(handle, 'failed', {
        errorCode: firstErr?.errorCode ?? ERROR_CODES.PROVIDER_UNAVAILABLE,
        errorMessage: firstErr?.errorMessage ?? 'None of the agents could write a draft.',
      });
      return;
    }

    // - 2->1 (or 3->1) -> auto-downgrade to `completed_degraded`
    if (succeededR1.length === 1) {
      handle.degraded = true;
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'run.degraded',
        payload: {
          reason: 'insufficient_peers_for_council',
          succeededAgents: succeededR1.map((o) => o.agentId),
          failedAgents: failedR1.map((o) => o.agentId),
          message: `Only ${nameAgents(succeededR1.map((o) => o.agentId))} wrote a draft, so that is the answer.`,
        },
      });
      await this.finalizeRunAndPostProcess(handle, 'completed_degraded', {
        assistantSample: succeededR1[0]?.cleanText,
      });
      return;
    }

    // - 3->2 -> emit `run.degraded` (unless already emitted by proceedEarly) and continue to R2
    if (failedR1.length > 0 && !handle.r1ProceededEarly) {
      handle.degraded = true;
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'run.degraded',
        payload: {
          reason: 'agent_degraded',
          succeededAgents: succeededR1.map((o) => o.agentId),
          failedAgents: failedR1.map((o) => o.agentId),
          message: `${nameAgents(succeededR1.map((o) => o.agentId))} go on without ${nameAgents(failedR1.map((o) => o.agentId))}.`,
        },
      });
    }

    const r1Drafts: PeerDraftInput[] = succeededR1.map((o) => ({
      agentId: o.agentId,
      content: o.cleanText,
      citations: o.message.citations,
    }));

    // --- Round 2: Cross-Critique ---
    const critiques = await this.executeCouncilCritiqueRound(handle, r1Drafts, 2, 'critique');
    if (handle.abortController.signal.aborted) {
      await this.finalizeRunAndPostProcess(handle, 'aborted', {
        errorCode: ERROR_CODES.RUN_ABORTED,
        errorMessage: handle.stopReason ?? 'You stopped it.',
      });
      return;
    }

    // --- Round 3: Fresh-Context Moderator Synthesis ---
    await this.executeCouncilSynthesisRound(handle, r1Drafts, critiques, 3);
  }

  private async executePromotedCouncil(
    handle: ActiveRunHandle,
    r1Drafts: PeerDraftInput[],
  ): Promise<void> {
    await this.runWithLifecycle(handle, async () => {
      const critiques = await this.executeCouncilCritiqueRound(handle, r1Drafts, 2, 'critique');
      if (handle.abortController.signal.aborted) {
        await this.finalizeRunAndPostProcess(handle, 'aborted', {
          errorCode: ERROR_CODES.RUN_ABORTED,
          errorMessage: handle.stopReason ?? 'You stopped it.',
        });
        return;
      }
      await this.executeCouncilSynthesisRound(handle, r1Drafts, critiques, 3);
    });
  }

  private async executeAdditionalCouncilRound(
    handle: ActiveRunHandle,
    originalDrafts: PeerDraftInput[],
    prior: PriorCouncilRounds,
    rebuttalRoundIndex: number,
  ): Promise<void> {
    await this.runWithLifecycle(handle, async () => {
      const critiques = await this.executeCouncilCritiqueRound(
        handle,
        originalDrafts,
        rebuttalRoundIndex,
        'rebuttal',
        prior,
      );
      if (handle.abortController.signal.aborted) {
        await this.finalizeRunAndPostProcess(handle, 'aborted', {
          errorCode: ERROR_CODES.RUN_ABORTED,
          errorMessage: handle.stopReason ?? 'You stopped it.',
        });
        return;
      }
      await this.executeCouncilSynthesisRound(
        handle,
        originalDrafts,
        [...prior.critiques, ...critiques],
        rebuttalRoundIndex + 1,
        { previousSynthesis: prior.synthesis, critiqueRoundIndex: rebuttalRoundIndex },
      );
    });
  }

  private async executeManualSynthesis(
    handle: ActiveRunHandle,
    r1Drafts: PeerDraftInput[],
    r2Critiques: CouncilCritique[],
    synthesisRoundIndex: number,
    previousSynthesis: string | null,
  ): Promise<void> {
    await this.runWithLifecycle(handle, async () => {
      await this.executeCouncilSynthesisRound(handle, r1Drafts, r2Critiques, synthesisRoundIndex, {
        previousSynthesis,
      });
    });
  }

  private async executeCouncilCritiqueRound(
    handle: ActiveRunHandle,
    drafts: readonly PeerDraftInput[],
    roundIndex: number,
    roundKind: 'critique' | 'rebuttal',
    prior: PriorCouncilRounds = { critiques: [], synthesis: null },
  ): Promise<CouncilCritique[]> {
    handle.phase = 'r2';
    if (await this.failIfThreadMissing(handle)) return [];
    const thread = this.repo.getThread(handle.threadId)!;

    // Consume any queued R2 steers and broadcast `steer.applied`
    const steers = handle.pendingR2Steers.splice(0, handle.pendingR2Steers.length);
    if (steers.length > 0) {
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'steer.applied',
        payload: {
          appliedTo: 'r2',
          roundIndex,
          messageIds: steers.map((s) => s.messageId),
        },
      });
    }

    // Per-reviewer independent shuffling of peer proposals
    const reviewerShuffles = new Map<ProviderId, ReturnType<typeof shufflePeersForReviewer>>();
    const roundLabelMap: Record<string, Record<string, ProviderId>> = {};

    for (const draft of drafts) {
      const shuffled = shufflePeersForReviewer(draft.agentId, drafts);
      reviewerShuffles.set(draft.agentId, shuffled);
      // Store canonical proposal_A -> agentId map in round metadata
      const compactMap: Record<string, ProviderId> = {};
      for (const p of shuffled.peers) {
        compactMap[p.label] = p.agentId;
      }
      roundLabelMap[draft.agentId] = compactMap;
    }

    const round = this.repo.createRound({
      runId: handle.runId,
      roundIndex,
      roundKind,
      labelMapJson: JSON.stringify(roundLabelMap),
      status: 'running',
    });
    this.repo.updateRunStatus(handle.runId, 'running', { currentRound: roundIndex });
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.started',
      payload: { round },
    });

    const roundSpan = handle.tracer.startSpan('round.start', {
      attributes: { roundIndex, roundKind },
    });

    const sources = uniteCitations(...[...drafts, ...prior.critiques].map((d) => d.citations));
    const r2Outcomes = await Promise.all(
      drafts.map(async (selfDraft) => {
        const reviewerId = selfDraft.agentId;
        const shuffled = reviewerShuffles.get(reviewerId)!;
        // Fresh 128-bit nonce per round & reviewer (never disclosed to earlier rounds)
        const critiqueNonce = generateNonce();

        const labelOf = (agentId: ProviderId): string =>
          handle.councilConfig.anonymizePeers
            ? (shuffled.agentToLabel[agentId] ?? promptName(agentId))
            : promptName(agentId);
        const labelsIn = (critique: CouncilCritique): string =>
          this.critiqueLabels(handle.councilConfig, critique, (agentId) =>
            agentId === reviewerId ? 'you' : `your ${labelOf(agentId)}`,
          );

        // Each entry pairs a text with the fence it goes into once it has been fitted.
        const entries: Array<{ text: string; fence: (text: string) => string }> = [
          {
            text: withSources(selfDraft.content, selfDraft.citations),
            fence: (text) => fenceWithNonce('your_round1_draft', critiqueNonce, text),
          },
        ];
        const ownLast = prior.critiques.filter((c) => c.agentId === reviewerId).at(-1);
        if (ownLast) {
          const labels = labelsIn(ownLast);
          entries.push({
            text: withSources(ownLast.content, ownLast.citations),
            fence: (text) =>
              fenceWithNonce('your_last_critique', critiqueNonce, text, {
                round: String(ownLast.roundIndex),
                ...(labels ? { labels } : {}),
              }),
          });
        }
        for (const peer of shuffled.peers) {
          const label = labelOf(peer.agentId);
          entries.push({
            text: withSources(peer.content, peer.citations),
            fence: (text) => fencePeerOutput(label, critiqueNonce, text),
          });
          for (const critique of prior.critiques.filter((c) => c.agentId === peer.agentId)) {
            entries.push({
              text: withSources(critique.content, critique.citations),
              fence: (text) =>
                fencePeerOutput(
                  critiqueBlockId(label, critique.roundIndex),
                  critiqueNonce,
                  text,
                  labelsIn(critique),
                ),
            });
          }
        }
        if (prior.synthesis) {
          entries.push({
            text: prior.synthesis,
            fence: (text) => fenceWithNonce('previous_synthesis', critiqueNonce, text),
          });
        }

        const { prompt, fit } = this.buildSharedPrompt(handle, thread, critiqueNonce, {
          readers: [reviewerId],
          texts: entries.map((e) => e.text),
          fence: (texts) => texts.map((text, i) => entries[i]!.fence(text)),
        });

        const msg = this.repo.createMessage({
          threadId: handle.threadId,
          runId: handle.runId,
          roundId: round.id,
          role: 'assistant',
          kind: 'critique',
          agentId: reviewerId,
          transportMode: this.adapters.getConfiguredTransport(reviewerId),
          modelId: this.adapters.getCapabilities(reviewerId).models[handle.quality],
          status: 'streaming',
        });

        return this.streamMessageWithAdapter<CritiqueVerdict>({
          handle,
          runId: handle.runId,
          threadId: handle.threadId,
          roundId: round.id,
          roundIndex,
          roundKind,
          message: msg,
          agentId: reviewerId,
          quality: handle.quality,
          systemPrompt: this.withSteerRule(
            handle,
            buildCouncilRound2SystemPrompt({
              lens: handle.councilConfig.lens,
              nonce: critiqueNonce,
              anonymizePeers: handle.councilConfig.anonymizePeers,
              agentId: reviewerId,
              peers: shuffled.peers.map((peer) => peer.agentId),
              ...(roundKind === 'rebuttal' ? { rebuttalRound: roundIndex } : {}),
            }),
            critiqueNonce,
          ),
          prompt,
          fit,
          signal: handle.abortController.signal,
          tracer: handle.tracer,
          verdictSchema: CritiqueVerdictSchema,
          transformVerdict: (verdict) =>
            deanonymizeCritiqueVerdict(verdict, shuffled.labelToAgent, reviewerId),
          sources,
        });
      }),
    );

    const succeeded = r2Outcomes.filter((o) => o.ok && o.cleanText.trim().length > 0);
    const failed = r2Outcomes.filter((o) => !o.ok || o.cleanText.trim().length === 0);

    await this.runAfterRoundHook(handle, roundIndex, roundKind, r2Outcomes);

    const roundStatus = handle.abortController.signal.aborted
      ? 'aborted'
      : succeeded.length > 0
        ? 'completed'
        : 'failed';
    this.repo.updateRoundStatus(round.id, roundStatus);
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.completed',
      payload: {
        roundId: round.id,
        roundIndex,
        roundKind,
        status: roundStatus,
        succeededAgents: succeeded.map((o) => o.agentId),
        failedAgents: failed.map((o) => o.agentId),
      },
    });
    roundSpan.end({ status: roundStatus === 'failed' ? 'error' : 'ok' });

    if (!handle.abortController.signal.aborted && failed.length > 0) {
      handle.degraded = true;
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'run.degraded',
        payload: {
          reason: 'r2_partial_failure',
          succeededAgents: succeeded.map((o) => o.agentId),
          failedAgents: failed.map((o) => o.agentId),
          message: `${succeeded.length} of ${drafts.length} agents checked the drafts. The final answer uses those checks.`,
        },
      });
    }

    return succeeded.map((o) => ({
      agentId: o.agentId,
      content: o.cleanText,
      verdict: o.parsedVerdict,
      citations: o.message.citations,
      roundIndex,
      labelToAgent: roundLabelMap[o.agentId] ?? {},
    }));
  }

  private async executeCouncilSynthesisRound(
    handle: ActiveRunHandle,
    r1Drafts: readonly PeerDraftInput[],
    critiques: readonly CouncilCritique[],
    roundIndex: number,
    opts: { previousSynthesis?: string | null; critiqueRoundIndex?: number } = {},
  ): Promise<void> {
    handle.phase = 'synthesis';
    if (await this.failIfThreadMissing(handle)) return;
    const thread = this.repo.getThread(handle.threadId)!;

    // Consume any late steers promoted to synthesis (plus any remaining R2 steers).
    // Next-round steers stay persisted for +1 Round and are not applied here.
    const steers = [
      ...handle.pendingR2Steers.splice(0, handle.pendingR2Steers.length),
      ...handle.pendingSynthesisSteers.splice(0, handle.pendingSynthesisSteers.length),
    ];
    this.persistHandleNextRoundSteers(handle);
    if (steers.length > 0) {
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'steer.applied',
        payload: {
          appliedTo: 'synthesis',
          roundIndex,
          messageIds: steers.map((s) => s.messageId),
        },
      });
    }

    const participants = dedupeProviders([
      ...r1Drafts.map((d) => d.agentId),
      ...critiques.map((c) => c.agentId),
    ]);

    // Stances and confidence describe the latest round only, so nobody is counted twice.
    const talliedRound =
      opts.critiqueRoundIndex ?? Math.max(2, ...critiques.map((c) => c.roundIndex));
    const tally = buildCritiqueTally(
      critiques.filter((c) => c.roundIndex === talliedRound),
      participants,
    );
    const previousSynthesis = opts.previousSynthesis ?? null;

    // Fresh 128-bit nonce specifically for Moderator Synthesis (never disclosed to R1/R2 agents)
    const synthesisNonce = generateNonce();
    const sources = [
      ...r1Drafts.map((d) => ({
        id: `${promptName(d.agentId)}_round1`,
        labels: '',
        text: withSources(d.content, d.citations),
      })),
      ...critiques.map((c) => ({
        id: `${promptName(c.agentId)}_round${c.roundIndex}`,
        labels: this.critiqueLabels(handle.councilConfig, c, promptName),
        text: withSources(c.content, c.citations),
      })),
    ];
    const links = uniteCitations(...[...r1Drafts, ...critiques].map((d) => d.citations));
    const initialModerator = this.resolveInitialModerator(handle.councilConfig, participants);
    const material = this.materialFor(handle, r1Drafts, critiques, previousSynthesis);
    const { prompt: synthesisPrompt, fit } = this.buildSharedPrompt(handle, thread, synthesisNonce, {
      // Any participant may have to take over from the first moderator.
      readers: [initialModerator, ...participants],
      ...this.finalAnswerTexts(material, sources, synthesisNonce),
      after: [formatTallyBlock(tally, talliedRound, synthesisNonce), buildCouncilSynthesisStart()],
    });

    const defaultSysPrompt = this.withSteerRule(
      handle,
      buildCouncilSynthesisSystemPrompt({
        lens: handle.councilConfig.lens,
        nonce: synthesisNonce,
        participants,
        hasPreviousSynthesis: previousSynthesis !== null,
        anonymizePeers: handle.councilConfig.anonymizePeers,
      }),
      synthesisNonce,
    );

    // Run `before_synthesis` intercept hook
    const synthHook = await this.hooks.runBeforeSynthesis({
      runId: handle.runId,
      threadId: handle.threadId,
      moderator: initialModerator,
      participatingAgents: participants,
      systemPrompt: defaultSysPrompt,
      prompt: synthesisPrompt,
    });

    if (synthHook.action === 'veto') {
      await this.finalizeRunAndPostProcess(handle, 'completed_degraded', {
        errorCode: synthHook.code,
        errorMessage: synthHook.message,
      });
      return;
    }

    const primaryModerator = synthHook.context.moderator;
    const finalSystemPrompt = synthHook.context.systemPrompt ?? defaultSysPrompt;
    const finalPrompt = synthHook.context.prompt ?? synthesisPrompt;
    // What a hook has written goes to everybody as it is.
    const finalFit = finalPrompt === synthesisPrompt ? { fit } : {};

    const round = this.repo.createRound({
      runId: handle.runId,
      roundIndex,
      roundKind: 'synthesis',
      status: 'running',
    });
    this.repo.updateRunStatus(handle.runId, 'running', {
      currentRound: roundIndex,
      moderatorAgent: primaryModerator,
    });
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.started',
      payload: { round, moderator: primaryModerator },
    });

    const roundSpan = handle.tracer.startSpan('round.start', {
      attributes: { roundIndex, roundKind: 'synthesis', moderator: primaryModerator },
    });

    const attemptSynthesis = async (
      modAgent: ProviderId,
      stepRoleLabel?: string,
    ): Promise<AgentStreamOutcome<SynthesisVerdict>> => {
      const msg = this.repo.createMessage({
        threadId: handle.threadId,
        runId: handle.runId,
        roundId: round.id,
        role: 'assistant',
        kind: 'synthesis',
        agentId: modAgent,
        transportMode: this.adapters.getConfiguredTransport(modAgent),
        modelId: this.adapters.getCapabilities(modAgent).models[handle.quality],
        stepRoleLabel: stepRoleLabel ?? null,
        status: 'streaming',
      });

      return this.streamMessageWithAdapter<SynthesisVerdict>({
        handle,
        runId: handle.runId,
        threadId: handle.threadId,
        roundId: round.id,
        roundIndex,
        roundKind: 'synthesis',
        message: msg,
        agentId: modAgent,
        quality: handle.quality,
        systemPrompt: finalSystemPrompt,
        prompt: finalPrompt,
        ...finalFit,
        attachments: handle.attachments,
        signal: handle.abortController.signal,
        tracer: handle.tracer,
        verdictSchema: SynthesisVerdictSchema,
        transformVerdict: withDecisionId,
        completeAnswer: (text) => withFinishedWork(text, material),
        sources: links,
        adoptSources: true,
      });
    };

    // --- 3-Step Moderator Recovery ---
    // Step 1: Primary moderator (+ 1 transient retry if retryable)
    let outcome = await attemptSynthesis(primaryModerator);

    if (!outcome.ok && !handle.abortController.signal.aborted && outcome.retryable) {
      handle.tracer.emit('adapter.retry', {
        attributes: {
          provider: primaryModerator,
          reason: outcome.errorCode ?? 'transient_error',
          attempt: 2,
        },
      });
      await abortableDelay(250, handle.abortController.signal);
      if (!handle.abortController.signal.aborted) {
        outcome = await attemptSynthesis(primaryModerator);
      }
    }

    // Step 2: Automatic fallback to next healthy surviving participant badged `(fallback)`
    if (!outcome.ok && !handle.abortController.signal.aborted) {
      const fallbackCandidates = fourFirst(participants.filter((p) => p !== primaryModerator));
      for (const fallbackMod of fallbackCandidates) {
        if (handle.abortController.signal.aborted) break;
        handle.degraded = true;
        const badge = `Synthesized by ${agentName(fallbackMod)} (fallback)`;

        this.repo.updateRunStatus(handle.runId, 'running', {
          moderatorAgent: fallbackMod,
        });
        this.eventBus.publish({
          threadId: handle.threadId,
          runId: handle.runId,
          type: 'run.degraded',
          payload: {
            reason: 'moderator_fallback',
            failedModerator: primaryModerator,
            fallbackModerator: fallbackMod,
            badge,
            errorCode: outcome.errorCode,
          },
        });

        outcome = await attemptSynthesis(fallbackMod, badge);
        if (outcome.ok) break;
      }
    }

    if (handle.abortController.signal.aborted) {
      this.repo.updateRoundStatus(round.id, 'aborted');
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'round.completed',
        payload: { roundId: round.id, roundIndex, roundKind: 'synthesis', status: 'aborted' },
      });
      roundSpan.end({ status: 'error', errorCode: ERROR_CODES.RUN_ABORTED });
      await this.finalizeRunAndPostProcess(handle, 'aborted', {
        errorCode: ERROR_CODES.RUN_ABORTED,
        errorMessage: handle.stopReason ?? 'You stopped it.',
      });
      return;
    }

    // Step 3: All synthesis attempts failed -> preserve R1+R2 for manual `synthesize(runId, moderator?)`
    if (!outcome.ok) {
      this.repo.updateRoundStatus(round.id, 'failed');
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'round.completed',
        payload: {
          roundId: round.id,
          roundIndex,
          roundKind: 'synthesis',
          status: 'failed',
          errorCode: outcome.errorCode,
        },
      });
      roundSpan.end({ status: 'error', errorCode: outcome.errorCode });

      await this.finalizeRunAndPostProcess(handle, 'completed_degraded', {
        errorCode: outcome.errorCode ?? ERROR_CODES.INTERNAL_ERROR,
        errorMessage:
          'The final answer could not be written. The drafts and checks are still there.',
        assistantSample: r1Drafts[0]?.content,
      });
      return;
    }

    this.repo.updateRoundStatus(round.id, 'completed');
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.completed',
      payload: {
        roundId: round.id,
        roundIndex,
        roundKind: 'synthesis',
        status: 'completed',
        moderator: outcome.agentId,
      },
    });
    roundSpan.end({ status: 'ok' });

    const finalStatus = handle.degraded ? 'completed_degraded' : 'completed';
    const verdict = outcome.parsedVerdict;

    await this.finalizeRunAndPostProcess(handle, finalStatus, {
      assistantSample: outcome.cleanText,
      consensus: verdict?.consensus,
      hasPendingDecision: Boolean(verdict?.decision_card && !verdict.decision_card.resolvedOptionId),
    });
  }

  // ---------------------------------------------------------------------------
  // Mode 4: Collaborate
  // ---------------------------------------------------------------------------

  /** Announces the notes that a starting turn is the first to see, whichever one they waited for. */
  private announceCollaborateSteers(
    handle: ActiveRunHandle,
    appliedTo: 'specialists' | 'review' | 'revision' | 'converge',
  ): void {
    const due = [
      handle.pendingSpecialistSteers,
      handle.pendingReviewSteers,
      handle.pendingConvergeSteers,
    ];
    for (const steer of due.flatMap((list) => list.splice(0, list.length))) {
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'steer.applied',
        payload: { messageId: steer.messageId, content: steer.content, appliedTo },
      });
    }
  }

  private fallbackTeamPlan(participants: readonly ProviderId[], prompt: string): TeamPlan {
    const agents = participants.slice(0, maxTeamParts(participants.length));
    return {
      goal: prompt.slice(0, 240) || 'Collaborative answer',
      execution: agents.length <= 1 ? 'solo' : 'team',
      ...(agents.length === 1 ? { soloAgent: agents[0] } : {}),
      needsRevisionRound: false,
      successCriteria: ['Produce a unified answer'],
      subtasks: agents.map((owner, idx) => ({
        id: `s${idx + 1}`,
        title: `${agentName(owner)} specialist slice`,
        owner,
        role: 'Specialist',
        instructions: 'Address the user request from your specialist role without rewriting teammate sections.',
        dependsOn: [],
      })),
      sharedArtifactOutline: agents.map((owner) => `${agentName(owner)} contribution`),
    };
  }

  private publishNotice(run: RunRef, message: string): void {
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.runId,
      type: 'run.notice',
      payload: { message },
    });
  }

  private openTeamRound(
    handle: ActiveRunHandle,
    roundIndex: number,
    roundKind: RoundKind,
    facts: Record<string, unknown> = {},
  ): RunRoundRecord {
    const { runId, threadId } = handle;
    const round = this.repo.createRound({ runId, roundIndex, roundKind, status: 'running' });
    this.repo.updateRunStatus(runId, 'running', { currentRound: roundIndex });
    this.eventBus.publish({ threadId, runId, type: 'round.started', payload: { round, ...facts } });
    return round;
  }

  private closeTeamRound(
    handle: ActiveRunHandle,
    round: RunRoundRecord,
    status: 'completed' | 'failed' | 'aborted',
  ): void {
    const { id: roundId, roundIndex, roundKind } = round;
    this.repo.updateRoundStatus(roundId, status);
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'round.completed',
      payload: { roundId, roundIndex, roundKind, status },
    });
  }

  private async finishStoppedTeam(handle: ActiveRunHandle, round?: RunRoundRecord): Promise<void> {
    if (round) this.closeTeamRound(handle, round, 'aborted');
    await this.finalizeRunAndPostProcess(handle, 'aborted', {
      errorCode: ERROR_CODES.RUN_ABORTED,
      errorMessage: handle.stopReason ?? 'You stopped it.',
    });
  }

  /**
   * Has the plan written. When the lead cannot do it one other agent is asked, who then leads the
   * team, so a single unavailable agent does not cost the run its plan. No outcome: none of the others may lead.
   */
  private async writeTeamPlan(
    handle: ActiveRunHandle,
    thread: ThreadRecord,
    round: RunRoundRecord,
    participants: readonly ProviderId[],
  ): Promise<{ lead: ProviderId; outcome: AgentStreamOutcome | null; failed: ProviderId[] }> {
    const nonce = generateNonce();
    const assembled = this.buildContextForThread(thread, handle.triggerPrompt, handle.runId, undefined, nonce);
    handle.needsCompaction = assembled.needsCompaction;
    const guardedPrior = handle.priorAnswerContext
      ? applySecretGuardToStoredText(handle.priorAnswerContext, this.config.secretGuardMode).text
      : '';
    const priorBlock = guardedPrior ? fenceWithNonce('shared_artifact', nonce, guardedPrior) : '';
    const { signal } = handle.abortController;

    const attempt = (lead: ProviderId): Promise<AgentStreamOutcome> => {
      const message = this.repo.createMessage({
        threadId: handle.threadId,
        runId: handle.runId,
        roundId: round.id,
        role: 'assistant',
        kind: 'team_plan',
        agentId: lead,
        transportMode: this.adapters.getConfiguredTransport(lead),
        modelId: this.adapters.getCapabilities(lead).models[handle.quality],
        status: 'streaming',
      });
      return this.streamMessageWithAdapter({
        handle,
        runId: handle.runId,
        threadId: handle.threadId,
        roundId: round.id,
        roundIndex: round.roundIndex,
        roundKind: 'team_plan',
        message,
        agentId: lead,
        quality: handle.quality,
        systemPrompt: buildTeamPlanSystemPrompt({
          lead,
          participants,
          nonce,
          access: this.teamAccess(handle, participants),
          allowSolo: handle.routeDecision?.source === 'llm',
          maxParts: maxTeamParts(participants.length),
          shares: Object.fromEntries(participants.map((id) => [id, shareOf(id, this.repo)])),
          mayAskUser: this.planCheckOf(thread) !== 'never',
        }),
        prompt: [assembled.prompt, priorBlock].filter(Boolean).join('\n\n'),
        fit: this.fitFor(thread, handle.triggerPrompt, handle.runId, nonce, {
          texts: guardedPrior ? [guardedPrior] : [],
          fence: (texts) => texts.map((text) => fenceWithNonce('shared_artifact', nonce, text)),
        }),
        attachments: handle.attachments,
        signal,
        tracer: handle.tracer,
      });
    };

    const lead = pickLead(participants, this.repo, this.adapters);
    const outcome = await attempt(lead);
    const isFinal = outcome.ok || outcome.aborted || signal.aborted;
    if (isFinal || outcome.errorCode === ERROR_CODES.BUDGET_EXCEEDED) return { lead, outcome, failed: [] };
    const others = await this.usableAgents(participants.filter((id) => id !== lead));
    if (others.length === 0 || signal.aborted) return { lead, outcome, failed: [] };

    const standIn = pickLead(others, this.repo, this.adapters);
    const mayLead = whoMayLead(others, this.adapters).length > 0;
    handle.degraded = true;
    this.repo.updateRunStatus(handle.runId, 'running', { moderatorAgent: standIn });
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'run.degraded',
      payload: {
        reason: 'plan_fallback',
        failedAgent: lead,
        fallbackAgent: standIn,
        message: `${agentName(lead)} could not make the plan, so ${
          mayLead ? `${agentName(standIn)} leads the team` : 'the others answer without one'
        }.`,
      },
    });
    return { lead: standIn, outcome: mayLead ? await attempt(standIn) : null, failed: [lead] };
  }

  /** Gives parts that change files to agents that may, and tells the user which parts moved. */
  private giveFilesToAble(
    handle: ActiveRunHandle,
    subtasks: TeamPlanSubtask[],
    participants: readonly ProviderId[],
  ): TeamPlanSubtask[] {
    const access = this.teamAccess(handle, participants);
    const able = firstInLine(participants.filter((id) => access[id]?.changes), this.repo);
    const { subtasks: next, moved } = moveFileParts(subtasks, able);
    for (const { from, to, title } of moved) {
      const [name, other] = [agentName(from), agentName(to)];
      this.publishNotice(handle, `${name} cannot change files here, so ${other} does "${title}" instead.`);
    }
    return next;
  }

  /** Keeps agents that should do less at one part, and tells the user which parts moved. */
  private spreadParts(
    run: RunRef & Pick<ActiveRunHandle, 'copy'>,
    subtasks: TeamPlanSubtask[],
    participants: readonly ProviderId[],
  ): TeamPlanSubtask[] {
    const withShare = (share: WorkShare) => participants.filter((id) => shareOf(id, this.repo) === share);
    const access = this.teamAccess(run, participants);
    const { subtasks: next, moved } = moveExtraParts(subtasks, {
      spared: withShare('less'),
      takers: [...withShare('more'), ...withShare('normal')],
      canReplace: (taker, owner, part) =>
        // Only a part that changes files needs somebody who may do that.
        canDoWorkOf(access[taker], { ...access[owner]!, changes: Boolean(part.files?.length && access[owner]?.changes) }),
    });
    for (const from of new Set(moved.map((m) => m.from))) {
      const changes = moved
        .filter((m) => m.from === from)
        .map((m) => `${agentName(m.to)} does "${m.title}"`);
      this.publishNotice(run, `${whyLess(from, this.repo)}, so ${changes.join(' and ')} instead.`);
    }
    return next;
  }

  /** The lead writes the plan and the final answer, so only the others can be without work. */
  private announceIdleAgents(
    run: RunRef,
    participants: readonly ProviderId[],
    lead: ProviderId,
    items: readonly WorkItemRecord[],
  ): void {
    const owners = new Set(items.map((item) => item.owner));
    const idle = participants.filter((id) => id !== lead && !owners.has(id));
    if (idle.length === 0) return;
    this.publishNotice(
      run,
      owners.size === 1
        ? `This plan has no part for ${joinNames(idle)}, who will check the work instead.`
        : `This plan has no part for ${joinNames(idle)}. The others share the work.`,
    );
  }

  /** The agents that can take a turn now, in the given order. */
  private async usableAgents(agents: readonly ProviderId[]): Promise<ProviderId[]> {
    const unique = dedupeProviders(agents);
    const checks = await Promise.all(unique.map((id) => this.adapters.isUsable(id)));
    return unique.filter((_, i) => checks[i]!.ok);
  }

  // --- Checking the plan -----------------------------------------------------

  /** Read anew each time, because the user can change it while the plan is written. */
  private planCheckOf(thread: ThreadRecord): PlanCheck {
    return (this.repo.getThread(thread.id) ?? thread).planCheck;
  }

  /** A plan that asks the user something waits as well, unless plans are never to wait. */
  private shouldCheckPlan(handle: ActiveRunHandle, thread: ThreadRecord, plan: TeamPlan): boolean {
    const planCheck = this.planCheckOf(thread);
    if (planCheck === 'never' || readExtras(this.repo.getRun(handle.runId))?.unattended) return false;
    return planCheck === 'always' || handle.quality === 'deep' || Boolean(plan.questions?.length);
  }

  /**
   * Waits until the user answers, the deadline passes or the run is stopped, whichever is first.
   * Once the user has begun to answer there is no deadline.
   */
  private waitForPlanAnswer(
    handle: ActiveRunHandle,
    plan: TeamPlan,
    workItems: readonly WorkItemRecord[],
    participants: ProviderId[],
  ): Promise<PlanWaitOutcome> {
    const { signal } = handle.abortController;
    const timeoutMs = this.config.planApprovalTimeoutMs;
    const deadlineMs = Date.now() + timeoutMs;
    const answer = new Promise<PlanWaitOutcome>((resolve) => {
      const onStop = () => wait.settle({ by: 'stopped' });
      const timer = setTimeout(() => {
        if (!wait.answering) wait.settle({ by: 'timeout' });
      }, timeoutMs);
      const wait: PlanWait = {
        deadlineMs,
        plan,
        participants,
        answering: false,
        hold: () => {
          clearTimeout(timer);
          wait.deadlineMs = null;
        },
        settle: (outcome) => {
          if (handle.planWait !== wait) return;
          handle.planWait = null;
          handle.planOutcome = outcome.by;
          clearTimeout(timer);
          signal.removeEventListener('abort', onStop);
          resolve(outcome);
        },
      };
      handle.planWait = wait;
      signal.addEventListener('abort', onStop, { once: true });
    });

    this.repo.updateRunStatus(handle.runId, 'waiting_steer');
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'team.plan.waiting',
      payload: { plan, workItems, deadlineMs, participants },
    });
    // Not awaited: a slow push service must not hold back an answer that is already there.
    void this.hooks.emitOnRunComplete({
      runId: handle.runId,
      threadId: handle.threadId,
      mode: handle.mode,
      status: 'waiting_steer',
      selectedAgents: handle.selectedAgents,
      durationMs: Date.now() - handle.startedAt,
      errorCode: null,
      asksQuestions: Boolean(plan.questions?.length),
      untilMs: deadlineMs,
      timestamp: Date.now(),
    });
    return answer;
  }

  /** The plan of this conversation that waits for an answer, for a page that was just loaded. */
  getPlanWaiting(
    threadId: string,
  ): { runId: string; deadlineMs: number | null; participants: ProviderId[] } | null {
    for (const { runId, threadId: owner, planWait } of this.activeRuns.values()) {
      if (owner !== threadId || !planWait) continue;
      return { runId, deadlineMs: planWait.deadlineMs, participants: [...planWait.participants] };
    }
    return null;
  }

  /** What linked AIs in this conversation do before the first word of their answers, for a page that was just loaded. */
  stagesOf(threadId: string): { [messageId: string]: AnswerStage } {
    const here = [...this.stages].filter(([, one]) => one.threadId === threadId);
    return Object.fromEntries(here.map(([messageId, { stage }]) => [messageId, stage]));
  }

  private tellStage(turn: RunRef & { message: MessageRecord }, stage: AnswerStage): void {
    if (this.stages.get(turn.message.id)?.stage === stage) return;
    this.stages.set(turn.message.id, { threadId: turn.threadId, stage });
    this.publishStage(turn, { stage });
  }

  private publishStage({ threadId, runId, message }: RunRef & { message: MessageRecord }, facts: Omit<MessageStage, 'messageId'>): void {
    const payload = { messageId: message.id, ...facts } satisfies MessageStage;
    this.eventBus.publish({ threadId, runId, type: 'message.stage', payload });
  }

  /** The user is busy with the plan, so the team does not start before the answer. */
  holdPlan(runId: string): void {
    const handle = this.activeRuns.get(runId);
    const wait = handle?.planWait;
    if (!handle || !wait) throw this.planNotWaiting(runId, handle);
    if (wait.deadlineMs === null) return;
    wait.hold();
    this.eventBus.publish({
      threadId: handle.threadId,
      runId,
      type: 'team.plan.waiting',
      payload: {
        plan: wait.plan,
        workItems: this.repo.listWorkItemsByRun(runId),
        deadlineMs: null,
        participants: wait.participants,
      },
    });
  }

  /** The user's answer to a waiting team plan. */
  async decidePlan(runId: string, decision: PlanDecision): Promise<RunRecord> {
    const run = this.repo.getRun(runId);
    if (!run) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }
    const handle = this.activeRuns.get(runId);
    const wait = handle?.planWait;
    if (!handle || !wait || wait.answering) throw this.planNotWaiting(runId, handle);

    const unknownQuestion = unknownQuestionId(wait.plan, decision);
    if (unknownQuestion !== undefined) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'The plan has no such question any more.',
        status: 400,
      });
    }
    if (decision.action === 'approve') {
      const [unknown] = unknownSubtaskIds(wait.plan, decision);
      if (unknown !== undefined) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'The plan has no such part any more.',
          status: 400,
        });
      }
      const outsider = Object.values(decision.owners ?? {}).find(
        (owner) => !wait.participants.includes(owner),
      );
      if (outsider) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: `${agentName(outsider)} is not part of this team. Choose ${wait.participants
            .map((id) => agentName(id))
            .join(', ')}.`,
          status: 400,
        });
      }
    }

    const answers = formatPlanAnswers(wait.plan, decision);
    if (answers) {
      wait.answering = true;
      let note: string;
      try {
        note = await this.guardNote(run, answers, { planDecision: decision.action });
      } catch (err) {
        wait.answering = false;
        if (wait.deadlineMs !== null && Date.now() >= wait.deadlineMs) wait.settle({ by: 'timeout' });
        throw err;
      }
      // Stop does not wait for the check above.
      if (handle.planWait !== wait) throw this.planNotWaiting(runId, handle);
      this.queueNote(run, note, handle);
    }
    wait.settle({ by: 'user', decision });
    return this.repo.updateRunStatus(runId, 'running') ?? run;
  }

  /** Changes the plan and its stored work items the way the user asked. */
  private applyPlanEdits(
    before: { plan: TeamPlan; dependencies: DependencyPlan; workItems: WorkItemRecord[] },
    decision: PlanDecision,
  ): { plan: TeamPlan; dependencies: DependencyPlan; workItems: WorkItemRecord[]; leftOut: string[] } {
    const { plan, dependencies, kept } = editPlan(before.plan, before.dependencies, {
      owners: decision.owners,
      remove: decision.action === 'solo' ? before.plan.subtasks.map((s) => s.id) : decision.remove,
    });
    const leftOut = before.workItems.filter((_, i) => !kept.includes(i));
    for (const item of leftOut) this.repo.updateWorkItem(item.id, { status: 'skipped' });
    const workItems = kept.map((index, i) => {
      const item = before.workItems[index]!;
      return this.repo.updateWorkItem(item.id, { owner: plan.subtasks[i]!.owner }) ?? item;
    });
    return { plan, dependencies, workItems, leftOut: leftOut.map((item) => item.title) };
  }

  /** Says why a plan cannot be answered (any more). */
  private planNotWaiting(runId: string, handle?: ActiveRunHandle): AppError {
    const events = this.repo.listEventsForRun(runId);
    const approved = events.find((ev) => ev.type === 'team.plan.approved');
    const outcome = handle?.planOutcome ?? approved?.payload.by;
    let message = 'This run has no plan that waits for your answer.';
    if (outcome === 'timeout') {
      message = 'The time to answer was up, so the team already started with the plan as it was.';
    } else if (outcome === 'user' || handle?.planWait?.answering) {
      message = 'This plan was already answered.';
    } else if (events.some((ev) => ev.type === 'team.plan.waiting')) {
      message = 'This run was stopped, so its plan can no longer be answered.';
    }
    return new AppError({ code: ERROR_CODES.RUN_CONFLICT, message, status: 409 });
  }

  // --- Giving a part to another agent ------------------------------------------------

  /**
   * Gives an unfinished part of a live team run to another agent. A turn that is running is
   * stopped, and the new agent gets what was written as a draft. An accepted hand-over is always
   * carried out, also when the old agent finishes at that very moment.
   */
  async assignWorkItem(runId: string, itemId: string, owner: ProviderId): Promise<WorkItemRecord> {
    const asked = this.findOpenPart(runId, itemId);
    if (asked.item.owner === owner) return asked.item;
    await this.assertCanTakeOver(asked.handle, owner);

    // Looked up again: the part may have been finished, moved or stopped during the check.
    const { handle, team, part, item } = this.findOpenPart(runId, itemId);
    if (item.owner === owner) return item;
    const from = item.owner;
    const stoppedMessageId = part.messageId;
    const status = stoppedMessageId ? 'reassigned' : 'pending';
    const { work, participants } = team;
    this.letIn(handle, owner);
    const updated = this.changeOwner(work, item, owner, status);
    if (!participants.includes(owner)) participants.push(owner);
    this.eventBus.publish({
      threadId: handle.threadId,
      runId,
      type: 'team.subtask.reassigned',
      payload: {
        ...this.describeSubtask(updated, owner),
        status,
        from,
        to: owner,
        by: 'user',
        stoppedMessageId,
      },
    });
    if (stoppedMessageId) {
      part.next = owner;
      handle.messageAbortControllers.get(stoppedMessageId)?.abort();
    }
    return updated;
  }

  /** The part, the list of parts and the plan all name the new owner, in the run and in the database. */
  private changeOwner(
    work: TeamWork,
    item: WorkItemRecord,
    owner: ProviderId,
    status: 'pending' | 'reassigned',
  ): WorkItemRecord {
    const updated = this.repo.updateWorkItem(item.id, { owner, status })!;
    work.items[work.items.findIndex((i) => i.id === item.id)] = updated;
    work.plan = {
      ...work.plan,
      subtasks: work.plan.subtasks.map((s) => (s.id === item.subtaskId ? { ...s, owner } : s)),
    };
    this.repo.updateRunPlan(item.runId, JSON.stringify(work.plan));
    return updated;
  }

  private findOpenPart(
    runId: string,
    itemId: string,
  ): { handle: ActiveRunHandle; team: LiveTeam; part: OpenPart; item: WorkItemRecord } {
    const item = this.repo.getWorkItem(itemId);
    if (!item || item.runId !== runId) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This run has no such part.',
        status: 404,
      });
    }
    const refuse = (message: string) =>
      new AppError({ code: ERROR_CODES.RUN_CONFLICT, message, status: 409 });
    const handle = this.activeRuns.get(runId);
    if (!handle || handle.abortController.signal.aborted) {
      throw refuse('This run is over, so its parts cannot be given to someone else any more.');
    }
    if (handle.planWait) {
      throw refuse('The plan still waits for your answer. Choose there who does this part.');
    }
    const part = handle.team?.open.get(itemId);
    if (!handle.team || !part) {
      throw refuse(
        item.status === 'completed'
          ? 'This part is already finished.'
          : 'Nobody is working on this part right now, so it cannot be given to someone else.',
      );
    }
    return { handle, team: handle.team, part, item };
  }

  private async assertCanTakeOver(handle: ActiveRunHandle, agent: ProviderId): Promise<void> {
    const name = agentName(agent);
    const [health, usable] = await Promise.all([
      this.adapters.getHealth(agent),
      this.adapters.isUsable(agent),
    ]);
    const unavailable = (message: string, code?: string) =>
      new AppError({
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message,
        status: 409,
        provider: agent,
        actionHint: getActionHint(code ?? ERROR_CODES.PROVIDER_UNAVAILABLE, agent),
      });
    if (!health.enabled || !health.ready || !usable.ok) {
      throw unavailable(`${name} is not available right now.`, usable.code);
    }
    const hasImages = Boolean(handle.attachments?.length);
    const run = this.repo.getRun(handle.runId)!;
    const neverPaid = readExtras(run)?.neverPaid;
    if (hasImages && !providerCanReceiveImages(health, this.adapters, neverPaid)) {
      throw unavailable(`${name} cannot look at the images in your message.`);
    }
    this.assertBudgetFor(run, [agent]);
    if (!neverPaid) this.assertRunBudget(handle, agent, hasImages);
  }

  /** The limit that also ends a turn before it starts, so that a part is not handed over for nothing. */
  private assertRunBudget(handle: ActiveRunHandle, agent: ProviderId, hasImages: boolean): void {
    const limit = this.config.maxRunCostUsd;
    if (limit <= 0 || handle.runCostUsd < limit || !this.mayUsePaidApi(agent, hasImages)) return;
    throw new AppError({
      code: ERROR_CODES.BUDGET_EXCEEDED,
      message: `The spend limit for one run ($${limit.toFixed(2)}) is reached, and ${agentName(agent)} uses a paid API.`,
      status: 402,
      actionHint: getActionHint(ERROR_CODES.BUDGET_EXCEEDED),
    });
  }

  // --- Prompts of the team's steps ---------------------------------------------

  /** The prompt when one agent answers alone after all. */
  private buildSoloTurn(
    notes: RunNotes,
    thread: ThreadRecord,
    agentId: ProviderId,
    quality: QualityTier,
  ): AgentTurn {
    const nonce = generateNonce();
    return {
      systemPrompt: this.withSteerRule(notes, buildDirectSystemPrompt({ agentId, quality }), nonce),
      ...this.buildSharedPrompt(notes, thread, nonce, { readers: [agentId], texts: [], fence: () => [] }),
      sources: [],
    };
  }

  private buildSubtaskTurn(
    notes: RunNotes,
    thread: ThreadRecord,
    work: TeamWork,
    item: WorkItemRecord,
    owner: ProviderId,
    { inputs, missingInputs, revision, unfinished, withoutNotes }: SubtaskInputs,
  ): AgentTurn {
    if (answersWhole(item) && !revision && !unfinished) {
      return this.buildSoloTurn(notes, thread, owner, this.repo.getRun(notes.runId)!.quality);
    }
    // Fresh for every turn, because teammates may be given what this one writes.
    const nonce = generateNonce();
    const about = revision && { item, items: work.items, patches: revision.patches };
    const { files } = plannedPart(work, item);
    const changesFiles = notes.copy.isOn && this.teamAccess(notes, [owner])[owner]?.changes === true;
    const peers = [
      ...inputs.map((s) => ({
        label: `${promptName(s.item.owner)}_${s.item.subtaskId}`,
        text: withFacts(s),
      })),
      ...(revision?.reviews ?? []).map((r) => ({
        label: `${promptName(r.agentId)}_review`,
        text: withSources(formatReview(r, about, notes.copy.isOn), r.citations),
      })),
      ...(unfinished
        ? [
            {
              label: `${promptName(unfinished.author)}_unfinished`,
              text: withSources(unfinished.text, unfinished.citations),
            },
          ]
        : []),
    ];
    const draft = revision ? [withFacts(revision.draft)] : [];
    const roles = work.items.map((w) => `- ${promptName(w.owner)}: ${w.role} (${w.title})`);
    const teamNotes = revision
      ? formatTeamNotes(revision.sections, work.questions)
      : // Nobody has been asked anything yet.
        formatTeamNotes(
          inputs.map((s) => ({ ...s, notes: s.notes && { ...s.notes, question: undefined } })),
          [],
        );
    const { prompt, fit } = this.buildSharedPrompt(notes, thread, nonce, {
      readers: [owner],
      before: [
        fenceWithNonce('work_plan', nonce, JSON.stringify(withPromptNames(work.plan), null, 2)),
        fenceWithNonce(
          'your_subtask',
          nonce,
          `${item.title}\nRole: ${item.role}\n\n${item.instructions}${changesFiles && files?.length ? `\n\nFiles to change: ${files.join(', ')}` : ''}${revision ? '\n\nRevision round: return the full corrected section.' : ''}`,
        ),
        fenceWithNonce('teammate_roles', nonce, roles.join('\n')),
        ...(missingInputs.length > 0
          ? [
              fenceWithNonce(
                'missing_inputs',
                nonce,
                missingInputs.map((line) => `- ${line}`).join('\n'),
              ),
            ]
          : []),
        ...(teamNotes ? [fenceWithNonce('team_notes', nonce, teamNotes)] : []),
      ],
      texts: [...peers.map((p) => p.text), ...draft],
      ...(revision ? { wholeInSmallRoom: peers.length } : {}),
      fence: (texts) =>
        texts.map((text, i) =>
          i < peers.length
            ? fencePeerOutput(peers[i]!.label, nonce, text)
            : fenceWithNonce('your_draft', nonce, text),
        ),
    });
    const systemPrompt = buildTeamSubtaskSystemPrompt({
      agentId: owner,
      role: item.role,
      nonce,
      hasInputs: inputs.length + missingInputs.length > 0,
      revision: Boolean(revision),
      hasUnfinished: Boolean(unfinished),
      hasOthersDraft: Boolean(revision && revision.draft.item.owner !== owner),
      hasOpenQuestions: Boolean(work.plan.questions?.length),
      hasNotes: teamNotes !== '',
      ...(changesFiles ? { changesFiles } : {}),
      // After the reviews there is no time left for questions.
      ...(revision || withoutNotes
        ? {}
        : { teammates: dedupeProviders(work.items.map((w) => w.owner)).filter((id) => id !== owner) }),
    });
    return {
      systemPrompt: this.withSteerRule(notes, systemPrompt, nonce),
      prompt,
      fit,
      sources: uniteCitations(
        ...inputs.map((s) => s.citations),
        revision?.draft.citations,
        ...(revision?.reviews ?? []).map((r) => r.citations),
        unfinished?.citations,
      ),
    };
  }

  private buildAnswerTurn(
    notes: RunNotes,
    thread: ThreadRecord,
    work: TeamWork,
    sections: readonly TeamSection[],
    questions: readonly TeamQuestion[],
    agentId: ProviderId,
  ): AgentTurn {
    const nonce = generateNonce();
    const own = sections.filter((s) => s.item.owner === agentId);
    const { prompt, fit } = this.buildSharedPrompt(notes, thread, nonce, {
      readers: [agentId],
      before: [fenceWithNonce('team_goal', nonce, formatTeamGoal(work.plan, work.leftOut))],
      texts: own.map(withFacts),
      fence: (texts) => {
        const draft = assembleArtifact(
          own.map((s, i) => ({ ...s, text: texts[i]! })),
          [],
          { forPrompt: true },
        );
        return draft ? [fenceWithNonce('your_draft', nonce, draft)] : [];
      },
      after: [fenceWithNonce('team_questions', nonce, listQuestions(questions, sections))],
    });
    const systemPrompt = buildTeamAnswerSystemPrompt({ agentId, nonce, hasOwnPart: own.length > 0 });
    return {
      systemPrompt: this.withSteerRule(notes, systemPrompt, nonce),
      prompt,
      fit,
      sources: uniteCitations(...own.map((s) => s.citations)),
    };
  }

  private buildReviewTurn(
    notes: RunNotes,
    thread: ThreadRecord,
    work: TeamWork,
    sections: readonly TeamSection[],
    reviewer: ProviderId,
  ): AgentTurn {
    const nonce = generateNonce();
    const authors = [...new Set(sections.map((s) => s.item.owner))];
    const own = this.teamAccess(notes, [reviewer])[reviewer];
    const peerLabel = (s: TeamSection) => `${promptName(s.item.owner)}_${s.item.subtaskId}`;
    const teamNotes = formatTeamNotes(sections, work.questions);
    const { prompt, fit } = this.buildSharedPrompt(notes, thread, nonce, {
      readers: [reviewer],
      before: [
        fenceWithNonce('team_goal', nonce, formatTeamGoal(work.plan, work.leftOut)),
        ...(teamNotes ? [fenceWithNonce('team_notes', nonce, teamNotes)] : []),
      ],
      texts: sections.map(withFacts),
      fence: (texts) => {
        const shown = sections.map((s, i) =>
          s.item.owner === reviewer
            ? { ...s, text: texts[i]! }
            : { ...s, text: `(See the peer_output block ${peerLabel(s)}.)` },
        );
        return [
          fenceWithNonce('shared_artifact', nonce, assembleArtifact(shown, [], { forPrompt: true })),
          ...sections.flatMap((s, i) =>
            s.item.owner === reviewer ? [] : [fencePeerOutput(peerLabel(s), nonce, texts[i]!)],
          ),
        ];
      },
    });
    return {
      systemPrompt: this.withSteerRule(
        notes,
        buildTeamReviewSystemPrompt({
          nonce,
          agentId: reviewer,
          authors,
          access: this.teamAccess(notes, authors),
          hasNotes: teamNotes !== '',
          ...(notes.copy.hasChanges && (own?.files || own?.text) ? { checksFiles: true } : {}),
        }),
        nonce,
      ),
      prompt,
      fit,
      sources: uniteCitations(...sections.map((s) => s.citations)),
    };
  }

  private buildMergeTurn(
    notes: RunNotes,
    thread: ThreadRecord,
    inputs: MergeInputs,
    writer: ProviderId,
    withoutVerdict = false,
  ): AgentTurn {
    const { sections, openPatches, reviews } = inputs;
    const nonce = generateNonce();
    const teamNotes = formatTeamNotes(sections, inputs.questions);
    const { prompt, fit } = this.buildSharedPrompt(notes, thread, nonce, {
      readers: [writer],
      before: [
        fenceWithNonce('team_goal', nonce, formatTeamGoal(inputs.plan, inputs.leftOut)),
        ...(teamNotes ? [fenceWithNonce('team_notes', nonce, teamNotes)] : []),
      ],
      texts: [
        ...sections.map(withFacts),
        ...openPatches.map((p) => p.patch),
        ...reviews.map((r) => withSources(formatReview(r, undefined, notes.copy.isOn), r.citations)),
      ],
      fence: (texts) => {
        const patchTexts = texts.slice(sections.length);
        const reviewTexts = patchTexts.slice(openPatches.length);
        return [
          fenceWithNonce(
            'shared_artifact',
            nonce,
            assembleArtifact(
              sections.map((s, i) => ({ ...s, text: texts[i]! })),
              openPatches.map((p, i) => ({ ...p, patch: patchTexts[i]! })),
              { forPrompt: true },
            ),
          ),
          ...reviews.map((r, i) => fencePeerOutput(`${promptName(r.agentId)}_review`, nonce, reviewTexts[i]!)),
        ];
      },
    });
    const systemPrompt = buildTeamConvergeSystemPrompt({
      nonce,
      participants: inputs.participants,
      access: this.teamAccess(notes, inputs.participants),
      hasNotes: teamNotes !== '',
      hasOpenQuestions: Boolean(inputs.plan.questions?.length),
      ...(notes.copy.hasChanges ? { hasChangedFiles: true } : {}),
      ...(withoutVerdict ? { withoutVerdict } : {}),
    });
    return {
      systemPrompt: this.withSteerRule(notes, systemPrompt, nonce),
      prompt,
      fit,
      sources: uniteCitations(...[...sections, ...reviews].map((part) => part.citations)),
      ...(isBuiltIn(writer) ? {} : { completeAnswer: (text) => withPartsFirst(text, assembleArtifact(sections, openPatches)) }),
    };
  }

  // --- Subtasks and the final answer ---------------------------------------------

  private describeSubtask(item: WorkItemRecord, owner: ProviderId) {
    return {
      workItemId: item.id,
      subtaskId: item.subtaskId,
      title: item.title,
      role: item.role,
      owner,
      agent: owner,
    };
  }

  private startSubtask(run: RunRef, item: WorkItemRecord, message: MessageRecord): void {
    const owner = message.agentId ?? item.owner;
    this.repo.updateWorkItem(item.id, { status: 'running', owner, messageId: message.id });
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.runId,
      type: 'team.subtask.started',
      payload: {
        ...this.describeSubtask(item, owner),
        status: 'running',
        messageId: message.id,
        revision: message.kind === 'team_revision',
      },
    });
  }

  /**
   * Records how a subtask stands after a turn. A failed revision or retry leaves the section that
   * was there before, so the subtask then stays completed. `item` is its state before the turn.
   */
  private finishSubtask(
    run: RunRef,
    item: WorkItemRecord,
    message: MessageRecord,
    ok: boolean,
  ): WorkItemRecord {
    const owner = message.agentId ?? item.owner;
    const next =
      ok || item.status !== 'completed'
        ? { status: ok ? ('completed' as const) : ('failed' as const), owner, messageId: message.id }
        : { status: item.status, owner: item.owner, messageId: item.messageId };
    const updated = this.repo.updateWorkItem(item.id, next) ?? { ...item, ...next };
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.runId,
      type: 'team.subtask.done',
      payload: {
        ...this.describeSubtask(updated, updated.owner),
        status: updated.status,
        ok: updated.status === 'completed',
        messageId: updated.messageId,
      },
    });
    return updated;
  }

  /** Has each agent answer what its teammates asked, all its questions in one call. A failed answer stays open. */
  private async runAnswerRound(
    handle: ActiveRunHandle,
    thread: ThreadRecord,
    work: TeamWork,
    sections: readonly TeamSection[],
    asked: readonly AskedQuestion[],
    roundIndex: number,
  ): Promise<void> {
    const round = this.openTeamRound(handle, roundIndex, 'team_answer');
    work.questions = asked.map((q) => this.repo.createTeamQuestion({ runId: handle.runId, ...q }));
    for (const question of work.questions) this.announceQuestion(handle, question);

    const answers = await Promise.all(
      dedupeProviders(asked.map((q) => q.to)).map(async (agentId) => {
        const questions = work.questions.filter((q) => q.to === agentId);
        const message = this.repo.createMessage({
          threadId: handle.threadId,
          runId: handle.runId,
          roundId: round.id,
          role: 'assistant',
          kind: 'team_answer',
          agentId,
          transportMode: this.adapters.getConfiguredTransport(agentId),
          modelId: this.adapters.getCapabilities(agentId).models[handle.quality],
          status: 'streaming',
        });
        const outcome = await this.streamMessageWithAdapter({
          handle,
          runId: handle.runId,
          threadId: handle.threadId,
          roundId: round.id,
          roundIndex,
          roundKind: 'team_answer',
          message,
          agentId,
          quality: handle.quality,
          ...this.buildAnswerTurn(handle, thread, work, sections, questions, agentId),
          signal: handle.abortController.signal,
          tracer: handle.tracer,
        });
        return this.recordAnswers(handle, questions, outcome);
      }),
    );
    const updated = new Map(answers.flat().map((q) => [q.id, q]));
    work.questions = work.questions.map((q) => updated.get(q.id) ?? q);
    const { aborted } = handle.abortController.signal;
    const isAnswered = work.questions.some((q) => q.answer !== null);
    this.closeTeamRound(handle, round, aborted ? 'aborted' : isAnswered ? 'completed' : 'failed');
  }

  private announceQuestion(run: RunRef, question: TeamQuestion): void {
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.runId,
      type: 'team.question',
      payload: { question },
    });
  }

  /** Stores the answers in one reply with the questions they belong to. */
  private recordAnswers(
    run: RunRef,
    questions: readonly TeamQuestion[],
    outcome: AgentStreamOutcome,
  ): TeamQuestion[] {
    if (!outcome.ok) return [];
    const answers = splitAnswers(outcome.cleanText, questions.length);
    return questions.flatMap((question, i) => {
      const answer = answers[i];
      if (!answer) return [];
      this.repo.answerTeamQuestion(question.id, answer, outcome.message.id);
      const answered = { ...question, answer, answerMessageId: outcome.message.id };
      this.announceQuestion(run, answered);
      return [answered];
    });
  }

  /**
   * Has the final answer written from the team's work. When one agent cannot do it the next one
   * takes over, so a single unavailable agent does not cost the run its answer.
   */
  private async writeFinalAnswer(opts: {
    run: RunNotes & RunRef & { readonly quality: QualityTier };
    thread: ThreadRecord;
    inputs: MergeInputs;
    round: Pick<RunRoundRecord, 'id' | 'roundIndex'>;
    /** The agent whose task it is. Anyone else stands in for it. */
    lead: ProviderId;
    writers: readonly ProviderId[];
    attachments?: AttachmentRecord[];
    signal: AbortSignal;
    tracer: RunTracer;
    handle?: ActiveRunHandle;
    /** The failed message that a stand-in replaces, when the user retried it. */
    retriedFromMessageId?: string;
    /** Checks a prompt before it is sent, as a retry does. */
    guardPrompt?: (prompt: string) => Promise<string>;
  }): Promise<AgentStreamOutcome<SynthesisVerdict>> {
    const { run, lead, round } = opts;
    const attempt = async (writer: ProviderId, withoutVerdict = false): Promise<AgentStreamOutcome<SynthesisVerdict>> => {
      const name = agentName(writer);
      if (writer !== lead && !withoutVerdict) {
        this.eventBus.publish({
          threadId: run.threadId,
          runId: run.runId,
          type: 'run.degraded',
          payload: {
            reason: 'final_answer_fallback',
            failedAgent: lead,
            fallbackAgent: writer,
            message: `${agentName(lead)} could not write the final answer, so ${name} writes it.`,
          },
        });
      }
      const turn = this.buildMergeTurn(run, opts.thread, opts.inputs, writer, withoutVerdict);
      const { fit } = turn;
      const prompt = opts.guardPrompt ? await opts.guardPrompt(turn.prompt) : turn.prompt;
      const message = this.repo.createMessage({
        threadId: run.threadId,
        runId: run.runId,
        roundId: round.id,
        role: 'assistant',
        kind: 'team_converge',
        agentId: writer,
        transportMode: this.adapters.getConfiguredTransport(writer),
        modelId: this.adapters.getCapabilities(writer).models[run.quality],
        stepRoleLabel: writer === lead ? null : `Final answer by ${name} (stand-in)`,
        status: 'streaming',
      });
      return this.streamMessageWithAdapter<SynthesisVerdict>({
        ...(opts.handle ? { handle: opts.handle } : {}),
        copy: run.copy,
        runId: run.runId,
        threadId: run.threadId,
        roundId: round.id,
        roundIndex: round.roundIndex,
        roundKind: 'team_converge',
        message,
        agentId: writer,
        quality: run.quality,
        ...turn,
        prompt,
        ...(fit && opts.guardPrompt ? { fit: this.guardFit(fit) } : {}),
        adoptSources: true,
        attachments: opts.attachments,
        signal: opts.signal,
        tracer: opts.tracer,
        verdictSchema: SynthesisVerdictSchema,
        ...(opts.retriedFromMessageId ? { retriedFromMessageId: opts.retriedFromMessageId } : {}),
      });
    };

    const write = async (writer: ProviderId) => {
      const written = await attempt(writer);
      return wroteNoPart(written) && !opts.signal.aborted ? attempt(writer, true) : written;
    };

    const [first = lead, ...standIns] = opts.writers;
    let outcome = await write(first);
    for (const writer of standIns) {
      const isFinal = outcome.ok || outcome.aborted || opts.signal.aborted;
      if (isFinal || outcome.errorCode === ERROR_CODES.BUDGET_EXCEEDED) break;
      outcome = await write(writer);
    }
    return outcome;
  }

  /** Has each reviewer read all sections. Null when the run was stopped meanwhile. */
  private async runReviewRound(
    handle: ActiveRunHandle,
    thread: ThreadRecord,
    work: TeamWork,
    sections: readonly TeamSection[],
    reviewers: readonly ProviderId[],
    roundIndex: number,
  ): Promise<ReviewRound | null> {
    const round = this.openTeamRound(handle, roundIndex, 'team_review');
    const reviewOutcomes = await Promise.all(
      reviewers.map(async (agentId) => {
        const msg = this.repo.createMessage({
          threadId: handle.threadId,
          runId: handle.runId,
          roundId: round.id,
          role: 'assistant',
          kind: 'team_review',
          agentId,
          transportMode: this.adapters.getConfiguredTransport(agentId),
          modelId: this.adapters.getCapabilities(agentId).models[handle.quality],
          status: 'streaming',
        });
        const outcome = await this.streamMessageWithAdapter<TeamReview>({
          handle,
          runId: handle.runId,
          threadId: handle.threadId,
          roundId: round.id,
          roundIndex: round.roundIndex,
          roundKind: 'team_review',
          message: msg,
          agentId,
          quality: handle.quality,
          ...this.buildReviewTurn(handle, thread, work, sections, agentId),
          attachments: handle.attachments,
          signal: handle.abortController.signal,
          tracer: handle.tracer,
          verdictSchema: undefined,
        });
        const extracted = extractFencedTrailer(outcome.rawText, 'ai-collab-review', TeamReviewSchema, undefined, agentId);
        if (outcome.ok && extracted.verdict) {
          handle.copy.recordReview(agentId, outcome.whole ?? [], extracted.verdict);
        }
        return {
          agentId,
          ok: outcome.ok,
          review: extracted.verdict,
          prose: extracted.cleanText,
          citations: outcome.message.citations,
          messageId: msg.id,
        };
      }),
    );

    if (handle.abortController.signal.aborted) {
      await this.finishStoppedTeam(handle, round);
      return null;
    }

    const parsedReviews = reviewOutcomes
      .map((r) => r.review)
      .filter((r): r is TeamReview => r !== null);
    const reviews: TeamReviewEntry[] = reviewOutcomes.filter(
      (r) => r.ok && (r.review !== null || r.prose.trim().length > 0),
    );
    const patches = attributePatches(
      reviews,
      sections.map((r) => r.item),
    );
    const artifact = assembleArtifact(sections, patches);
    this.repo.updateRunArtifact(handle.runId, artifact);
    // What a linked AI wrote counts as text when its list of findings cannot be read.
    const isText = (r: (typeof reviewOutcomes)[number]): boolean =>
      !isBuiltIn(r.agentId) && r.ok && r.review === null && r.prose.trim().length > 0;
    const reviewFailed =
      reviewOutcomes.every((r) => !r.ok) || (parsedReviews.length === 0 && !reviewOutcomes.some(isText));
    if (reviewFailed || reviewOutcomes.some((r) => !r.ok || (r.review === null && !isText(r)))) {
      handle.degraded = true;
    }
    this.closeTeamRound(handle, round, reviewFailed ? 'failed' : 'completed');
    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'team.review',
      payload: {
        artifactMd: artifact,
        reviews: reviewOutcomes.flatMap(({ agentId, messageId, review }) =>
          review ? [{ agentId, messageId, ...review }] : [],
        ),
      },
    });
    return { parsedReviews, reviews, patches };
  }

  /** The parts that problems in files go back to, as long as their agents may still change files. */
  private partsWithFileProblems(
    handle: ActiveRunHandle,
    work: TeamWork,
    sections: readonly TeamSection[],
    reviews: readonly TeamReview[],
  ): Set<string> {
    const paths = handle.copy.isOn ? reviews.flatMap((review) => (review.files ?? []).map(({ path }) => handle.copy.fileMeant(path))) : [];
    if (paths.length === 0) return new Set();
    const access = this.teamAccess(handle, dedupeProviders(sections.map(({ item }) => item.owner)));
    const parts = sections
      .filter(({ item }) => access[item.owner]?.changes)
      .map(({ item }) => ({ ...item, files: plannedPart(work, item).files ?? [] }));
    return partsOwning(paths, handle.copy.changed, parts);
  }

  private recordFinalAnswer(run: RunRef, outcome: AgentStreamOutcome<SynthesisVerdict>): void {
    this.repo.updateRunArtifact(run.runId, outcome.cleanText);
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.runId,
      type: 'team.converged',
      payload: {
        messageId: outcome.message.id,
        artifactMd: outcome.cleanText,
        verdict: outcome.parsedVerdict,
      },
    });
  }

  private async executeCollaborate(handle: ActiveRunHandle): Promise<void> {
    handle.phase = 'plan';
    if (await this.failIfThreadMissing(handle)) return;
    const thread = this.repo.getThread(handle.threadId)!;

    const healthyNow = (await listRoutableProviders(this.adapters, null, handle.selectedAgents)).map((p) => p.id);
    const participants = handle.selectedAgents.filter((id) => healthyNow.includes(id));
    if (participants.length === 0) {
      await this.finalizeRunAndPostProcess(handle, 'failed', {
        errorCode: ERROR_CODES.PROVIDER_UNAVAILABLE,
        errorMessage: 'No agent is ready to work in the team.',
      });
      return;
    }

    const usualLead = pickLead(participants, this.repo, this.adapters);
    this.repo.updateRunStatus(handle.runId, 'running', { moderatorAgent: usualLead });
    // A linked AI that is alone has nobody to divide the work with.
    const needsPlan =
      whoMayLead(participants, this.adapters).length > 0 && (participants.length > 1 || isBuiltIn(usualLead));
    const planRound = needsPlan ? this.openTeamRound(handle, 1, 'team_plan') : undefined;
    await this.openCopyFor(handle, participants);
    const {
      lead,
      outcome: planOutcome,
      failed: failedPlanners,
    } = planRound
      ? await this.writeTeamPlan(handle, thread, planRound, participants)
      : { lead: usualLead, outcome: null, failed: [] };
    if (handle.abortController.signal.aborted) return this.finishStoppedTeam(handle, planRound);

    /** Without a lead everybody answers the whole question, and one of them joins the answers. */
    const isLed = planOutcome !== null;
    const extractedPlan = extractFencedTrailer(
      planOutcome?.rawText ?? '',
      'ai-collab-plan',
      TeamPlanSchema,
      aliasesOf(participants),
      planOutcome?.agentId,
    );
    let plan: TeamPlan =
      extractedPlan.verdict ??
      (isLed
        ? this.fallbackTeamPlan(participants, handle.triggerPrompt)
        : planWithoutLead(participants.filter((id) => !failedPlanners.includes(id)), handle.triggerPrompt));
    const lost = countListedSubtasks(extractedPlan.rawJson) > plan.subtasks.length;
    // The app divides the work itself as well as a small AI would.
    const isUnreadable = planOutcome?.ok === true && !extractedPlan.verdict && !isBuiltIn(lead);
    if (lost || (isLed && !extractedPlan.verdict && !isUnreadable)) handle.degraded = true;
    if (extractedPlan.verdict && lost) {
      this.publishNotice(handle, 'A part of the plan could not be read, so the team works without it.');
    }
    if (isUnreadable && participants.length > 1) {
      this.publishNotice(
        handle,
        `The app divided the work itself, because the plan of ${agentName(lead)} could not be read.`,
      );
    }
    if (!isLed && plan.execution === 'team') {
      const writer = this.filesChangedBy(handle, plan.subtasks)?.owner;
      this.publishNotice(
        handle,
        `Nobody leads this team, so each one answers and ${agentName(lead)} joins the answers.` +
          (writer ? ` Only ${agentName(writer)} changes files.` : ''),
      );
    }

    const allowed = new Set(participants);
    plan = {
      ...plan,
      subtasks: plan.subtasks.map((st) => ({
        ...st,
        owner: allowed.has(st.owner) ? st.owner : lead,
      })),
    };
    plan = { ...plan, subtasks: foldExtraParts(plan.subtasks, maxTeamParts(participants.length)) };
    if (plan.execution === 'team' && plan.subtasks.length === 0) {
      const { subtasks } = this.fallbackTeamPlan(participants, handle.triggerPrompt);
      plan = { ...plan, subtasks };
    }
    if (!handle.copy.isOn) plan = { ...plan, subtasks: plan.subtasks.map(({ files: _files, ...part }) => part) };
    if (isLed && plan.execution === 'team' && participants.length > 1) {
      if (handle.copy.isOn) plan = { ...plan, subtasks: this.giveFilesToAble(handle, plan.subtasks, participants) };
      plan = { ...plan, subtasks: this.spreadParts(handle, plan.subtasks, participants) };
    }
    let dependencies = resolveDependencies(withUniqueRoles(withUniqueIds(plan.subtasks)));
    plan = withTidyQuestions({ ...plan, subtasks: dependencies.subtasks });

    this.repo.updateRunPlan(handle.runId, JSON.stringify(plan));
    if (planRound) this.closeTeamRound(handle, planRound, planOutcome?.ok ? 'completed' : 'failed');

    let workItems: WorkItemRecord[] = [];
    let leftOut: string[] = [];
    const subtasks =
      plan.execution === 'solo' || participants.length <= 1 ? [] : plan.subtasks;

    for (const st of subtasks) {
      workItems.push(
        this.repo.createWorkItem({
          runId: handle.runId,
          subtaskId: st.id,
          title: st.title,
          owner: st.owner,
          role: st.role,
          instructions: st.instructions,
          status: 'pending',
        }),
      );
    }

    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'team.plan',
      payload: { plan, workItems, lead, participants, fallback: !extractedPlan.verdict },
    });

    const isTeam = () => plan.execution === 'team' && participants.length > 1 && workItems.length > 0;
    if (isTeam() && dependencies.dropped.length > 0) {
      this.publishNotice(
        handle,
        `Some subtask dependencies in the plan could not be followed (${dependencies.dropped.join('; ')}). The team continues without them.`,
      );
    }
    if (isTeam() && isLed && this.shouldCheckPlan(handle, thread, plan)) {
      // The user can take long, and the folder may change meanwhile.
      if (handle.copy.isOpen) await handle.copy.close();
      const outcome = await this.waitForPlanAnswer(handle, plan, workItems, participants);
      if (outcome.by === 'stopped' || handle.abortController.signal.aborted) {
        for (const item of workItems) this.repo.updateWorkItem(item.id, { status: 'skipped' });
        return this.finishStoppedTeam(handle);
      }
      if (outcome.by === 'user') {
        const changesFiles = plan.subtasks.some((part) => part.files?.length);
        const edited = this.applyPlanEdits({ plan, dependencies, workItems }, outcome.decision);
        ({ dependencies, workItems, leftOut } = edited);
        plan = withoutAnswered(edited.plan, outcome.decision);
        if (workItems.length === 0) {
          // The plan was about files, so the one agent that is left should be able to change them.
          const access = this.teamAccess(handle, participants);
          const able = changesFiles ? participants.filter((id) => access[id]?.changes) : [];
          const [soloAgent = lead] = able.includes(lead) ? [] : firstInLine(able, this.repo);
          plan = { ...plan, execution: 'solo', soloAgent };
        }
        this.repo.updateRunPlan(handle.runId, JSON.stringify(plan));
      }
      this.repo.updateRunStatus(handle.runId, 'running');
      await this.openCopyFor(handle, participants);
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'team.plan.approved',
        payload: {
          plan,
          workItems: this.repo.listWorkItemsByRun(handle.runId),
          by: outcome.by,
          solo: !isTeam(),
        },
      });
    }

    if (!isTeam()) {
      const planned = plan.soloAgent && participants.includes(plan.soloAgent) ? plan.soloAgent : lead;
      const access = this.teamAccess(handle, participants);
      // Nobody answers without the folder or the web while another one could use it.
      const same = participants.filter((id) => canDoWorkOf(access[id], access[planned]));
      const alike = access[planned]?.changes ? participants.filter((id) => access[id]?.changes) : [];
      const [soloAgent = planned, ...others] = await this.usableAgents([planned, ...same, ...alike, ...participants]);
      handle.phase = 'converge';
      const soloRound = this.repo.createRound({
        runId: handle.runId,
        roundIndex: 2,
        roundKind: 'direct',
        status: 'running',
      });
      const { signal } = handle.abortController;
      const answerAlone = (agentId: ProviderId): Promise<AgentStreamOutcome> =>
        this.streamMessageWithAdapter({
          handle,
          runId: handle.runId,
          threadId: handle.threadId,
          roundId: soloRound.id,
          roundIndex: 2,
          roundKind: 'direct',
          message: this.repo.createMessage({
            threadId: handle.threadId,
            runId: handle.runId,
            roundId: soloRound.id,
            role: 'assistant',
            kind: 'reply',
            agentId,
            transportMode: this.adapters.getConfiguredTransport(agentId),
            modelId: this.adapters.getCapabilities(agentId).models[handle.quality],
            status: 'streaming',
          }),
          agentId,
          quality: handle.quality,
          ...this.buildSoloTurn(handle, thread, agentId, handle.quality),
          attachments: handle.attachments,
          signal,
          tracer: handle.tracer,
          mayChange: true,
        });
      this.announceCollaborateSteers(handle, 'converge');
      const askAlone = async (agentId: ProviderId): Promise<AgentStreamOutcome> => {
        const outcome = await answerAlone(agentId);
        // The agent is ready and only has less to use now, so it answers with what is left.
        if (outcome.errorCode !== ERROR_CODES.ACCESS_LOWERED || signal.aborted) return outcome;
        // Nobody switched that off, so the page says it above the answer.
        if (outcome.errorMessage === FOLDER_AWAY) handle.degraded = true;
        return answerAlone(agentId);
      };
      let soloOutcome = await askAlone(soloAgent);
      for (const next of others) {
        const isFinal = soloOutcome.ok || soloOutcome.aborted || signal.aborted;
        if (isFinal || soloOutcome.errorCode === ERROR_CODES.BUDGET_EXCEEDED) break;
        handle.degraded = true;
        soloOutcome = await askAlone(next);
      }
      if (handle.abortController.signal.aborted || soloOutcome.aborted) {
        return this.finishStoppedTeam(handle, soloRound);
      }
      this.repo.updateRoundStatus(soloRound.id, soloOutcome.ok ? 'completed' : 'failed');
      if (!soloOutcome.ok) {
        await this.finalizeRunAndPostProcess(handle, 'failed', {
          errorCode: soloOutcome.errorCode ?? ERROR_CODES.PROVIDER_UNAVAILABLE,
          errorMessage: soloOutcome.errorMessage ?? 'The agent could not finish.',
        });
        return;
      }
      this.repo.updateRunArtifact(handle.runId, soloOutcome.cleanText);
      await this.finalizeRunAndPostProcess(handle, handle.degraded ? 'completed_degraded' : 'completed', {
        assistantSample: soloOutcome.cleanText,
      });
      return;
    }

    this.announceIdleAgents(handle, participants, lead, workItems);

    // Phase 2 — specialists: independent subtasks overlap, dependent ones wait for their inputs
    handle.phase = 'specialists';
    handle.waitingSubtasks = workItems.length;
    const specRound = this.openTeamRound(handle, 2, 'subtask');
    // Later rounds are counted as they come, because not every run has all of them.
    let nextRound = 3;

    const work: TeamWork = { plan, items: workItems, leftOut, questions: [] };
    const ownComputers = linkedOnes(participants).filter((id) => this.adapters.placeOf(id) !== 'company').length;
    const waitLimitMs = MAX_DEPENDENCY_WAIT_TURNS * this.config.wallTimeoutMs * Math.max(1, ownComputers);
    const open = new Map<string, OpenPart>(
      workItems.map((item) => [item.id, { messageId: null, next: null }]),
    );
    handle.team = { work, participants, open };
    /** By work item: the text that the user took away from its writer in this round. */
    const unfinished = new Map<string, UnfinishedDraft>();
    /** By work item: the tools of its turns in this round. */
    const toolsOf = new Map<string, TurnGateway[]>();
    const ownerMs = ({ id }: WorkItemRecord) => (toolsOf.get(id) ?? []).reduce((sum, tools) => sum + tools.ownerMs(), 0);

    const writePart = async (
      item: WorkItemRecord,
      owner: ProviderId,
      turn: WorkItemTurn,
      part: OpenPart,
    ): Promise<AgentStreamOutcome> => {
      const revision = Boolean(turn.revision);
      this.announceCollaborateSteers(handle, revision ? 'revision' : 'specialists');
      const msg = this.repo.createMessage({
        threadId: handle.threadId,
        runId: handle.runId,
        roundId: turn.roundId,
        role: 'assistant',
        kind: revision ? 'team_revision' : 'subtask',
        agentId: owner,
        transportMode: this.adapters.getConfiguredTransport(owner),
        modelId: this.adapters.getCapabilities(owner).models[handle.quality],
        stepRoleLabel: item.role,
        status: 'streaming',
      });
      part.messageId = msg.id;
      this.startSubtask(handle, item, msg);
      const draft = unfinished.get(item.id);
      return this.streamMessageWithAdapter({
        handle,
        runId: handle.runId,
        threadId: handle.threadId,
        roundId: turn.roundId,
        roundIndex: turn.roundIndex,
        roundKind: revision ? 'team_revision' : 'subtask',
        message: msg,
        agentId: owner,
        quality: handle.quality,
        ...this.buildSubtaskTurn(handle, thread, work, item, owner, {
          ...turn,
          ...(draft ? { unfinished: draft } : {}),
        }),
        attachments: handle.attachments,
        signal: handle.abortController.signal,
        tracer: handle.tracer,
        mayChange: this.mayWriteFiles(handle, work.items, item),
        part: plannedPart(work, item),
        onTools: (tools) => toolsOf.set(item.id, [...(toolsOf.get(item.id) ?? []), tools]),
      });
    };

    const runWorkItem = async (
      item: WorkItemRecord,
      firstOwner: ProviderId,
      turn: WorkItemTurn,
    ): Promise<SpecialistResult> => {
      const part: OpenPart = open.get(item.id) ?? { messageId: null, next: null };
      open.set(item.id, part);
      let owner = firstOwner;
      let started = Date.now();
      let outcome = await writePart(item, owner, turn, part);
      let askedAgain = false;
      while (!handle.abortController.signal.aborted) {
        if (part.next) {
          const { cleanText: text, message } = outcome;
          if (text.trim()) unfinished.set(item.id, { author: owner, text, citations: message.citations });
          owner = part.next;
          part.next = null;
        } else if (outcome.errorCode === ERROR_CODES.ACCESS_LOWERED && !askedAgain) {
          // The agent is ready and only has less to use now, so it writes the part with what is left.
          askedAgain = true;
          // Nobody switched that off, so the page says it above the answer.
          if (outcome.errorMessage === FOLDER_AWAY) handle.degraded = true;
        } else if (wroteNoPart(outcome) && !turn.revision && !askedAgain) {
          askedAgain = true;
          turn = { ...turn, withoutNotes: true };
        } else {
          break;
        }
        started = Date.now();
        outcome = await writePart(item, owner, turn, part);
      }
      open.delete(item.id);
      const latencyMs = Date.now() - started;
      const ok = outcome.ok && outcome.cleanText.trim().length > 0;
      const finished = this.finishSubtask(handle, item, outcome.message, ok);
      return {
        item: finished,
        ok,
        text: outcome.cleanText,
        latencyMs,
        citations: outcome.message.citations,
        activity: outcome.message.activity,
        notes: parseTeamNotes(outcome.message.parsedVerdictJson),
      };
    };

    /** Filled in as subtasks finish; `null` until then. */
    const results: Array<SpecialistResult | null> = workItems.map(() => null);

    const inputsFor = (index: number): Pick<WorkItemTurn, 'inputs' | 'missingInputs'> => {
      const inputs: TeamSection[] = [];
      const missingInputs = [...dependencies.unavailable[index]!];
      for (const dep of dependencies.inputs[index]!) {
        const result = results[dep];
        const item = result?.item ?? workItems[dep]!;
        if (result?.ok) {
          inputs.push(result);
        } else {
          const why = result ? 'it failed.' : 'it has not finished in time.';
          missingInputs.push(describeMissingInput(item, why));
        }
      }
      return { inputs, missingInputs };
    };

    const runSubtask = async (index: number, owner: ProviderId): Promise<SpecialistResult> => {
      const result = await runWorkItem(workItems[index]!, owner, {
        roundId: specRound.id,
        roundIndex: specRound.roundIndex,
        ...inputsFor(index),
      });
      results[index] = result;
      if (!result.ok) failedWriters.add(result.item.owner);
      return result;
    };

    const reassigned = new Set<number>();
    const failedAgents = new Set<ProviderId>(failedPlanners);
    /** Everybody whose part did not come to its end, whoever has that part now. */
    const failedWriters = new Set<ProviderId>();
    /** The lead takes a failed part over, unless others are to do more of the work. */
    const pickReplacement = (able: readonly ProviderId[], index: number): ProviderId | undefined => {
      const { owner } = workItems[index]!;
      const access = this.teamAccess(handle, [...able, owner]);
      const changesFiles = Boolean(plannedPart(work, workItems[index]!).files?.length);
      const connected = access[owner]?.connections ? able.filter((id) => canUseServicesOf(access[id], access[owner])) : [];
      const fit = changesFiles ? able.filter((id) => access[id]?.changes) : connected;
      const willing = fourFirst(firstInLine(fit.length > 0 ? fit : able, this.repo));
      return willing.includes(lead) ? lead : willing[0];
    };
    const reassign = (
      index: number,
      from: ProviderId,
      to: ProviderId,
    ): Promise<SpecialistResult> => {
      handle.degraded = true;
      reassigned.add(index);
      failedAgents.add(from);
      const item = this.changeOwner(work, workItems[index]!, to, 'reassigned');
      const workItemId = item.id;
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'team.subtask.reassigned',
        payload: { ...this.describeSubtask(item, to), status: 'reassigned', from, to },
      });
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'run.degraded',
        payload: { reason: 'specialist_reassigned', workItemId, from, to },
      });
      return runSubtask(index, to);
    };

    const neededByOthers = new Set(dependencies.inputs.flat());
    await runInDependencyOrder({
      inputs: dependencies.inputs,
      waitLimitMs,
      ownerMs: (index) => ownerMs(workItems[index]!),
      run: async (index) => {
        handle.waitingSubtasks -= 1;
        const item = workItems[index]!;
        if (handle.abortController.signal.aborted) {
          this.repo.updateWorkItem(item.id, { status: 'skipped' });
          return;
        }
        const result = await runSubtask(index, item.owner);
        if (result.ok || !neededByOthers.has(index) || handle.abortController.signal.aborted) {
          return;
        }
        // Subtasks are waiting for this one, so hand it on now rather than after the phase.
        const failedOwners = new Set(
          results.flatMap((r) => (r && !r.ok ? [r.item.owner] : [])),
        );
        const target = pickReplacement(participants.filter((p) => !failedOwners.has(p)), index);
        if (target) await reassign(index, result.item.owner, target);
      },
    });

    if (handle.abortController.signal.aborted) return this.finishStoppedTeam(handle, specRound);

    const deliverable = () => results.filter((r): r is SpecialistResult => r !== null && r.ok);
    // While nothing is written, the team does not give up before everybody was asked.
    while (deliverable().length === 0 && !handle.abortController.signal.aborted) {
      const index = Math.max(0, results.findIndex((_, i) => !reassigned.has(i)));
      const from = results[index]?.item.owner;
      const unasked = participants.filter((id) => !failedWriters.has(id));
      const able = unasked.filter((id) => !failedAgents.has(id));
      const target = pickReplacement(able.length > 0 ? able : unasked, index);
      if (!from || !target) break;
      await reassign(index, from, target);
    }

    if (handle.abortController.signal.aborted) return this.finishStoppedTeam(handle, specRound);

    const survivors = deliverable();
    if (survivors.length > 0 && survivors.length < results.length) {
      handle.degraded = true;
      const fastestFirst = [...survivors].sort((a, b) => a.latencyMs - b.latencyMs);
      const able = dedupeProviders(fastestFirst.map((s) => s.item.owner));
      for (const [index, failed] of isLed ? results.entries() : []) {
        if (!failed || failed.ok || reassigned.has(index)) continue;
        const from = failed.item.owner;
        const others = able.filter((id) => id !== from);
        await reassign(index, from, pickReplacement(others, index) ?? from);
      }
    }

    if (handle.abortController.signal.aborted) return this.finishStoppedTeam(handle, specRound);

    const completedSpecialists = deliverable();
    this.closeTeamRound(handle, specRound, completedSpecialists.length > 0 ? 'completed' : 'failed');

    if (completedSpecialists.length === 0) {
      const ends = results.map((r) => this.repo.getMessage(r?.item.messageId ?? ''));
      const isLowered = ends.every((end) => end?.errorCode === ERROR_CODES.ACCESS_LOWERED);
      await this.finalizeRunAndPostProcess(handle, 'failed', {
        errorCode: isLowered ? ERROR_CODES.ACCESS_LOWERED : ERROR_CODES.PROVIDER_UNAVAILABLE,
        errorMessage: (isLowered && ends[0]?.errorDetail) || 'None of the agents could do its part.',
      });
      return;
    }

    // The phase stays as it is: a note that comes in now is first read by the reviewers.
    const asked = collectQuestions(
      isLed ? completedSpecialists : [],
      participants.filter((id) => !failedAgents.has(id)),
    );
    if (asked.length > 0) {
      await this.runAnswerRound(handle, thread, work, completedSpecialists, asked, nextRound++);
      if (handle.abortController.signal.aborted) return this.finishStoppedTeam(handle);
    }

    // Phase 3 — cross review
    handle.phase = 'review';
    this.announceCollaborateSteers(handle, 'review');
    let artifact = assembleArtifact(completedSpecialists, []);
    this.repo.updateRunArtifact(handle.runId, artifact);

    const authors = [...new Set(completedSpecialists.map((r) => r.item.owner))];
    const teammates = participants.filter((id) => !authors.includes(id) && !failedAgents.has(id));
    // A sole author would only be checking its own work.
    const reviewers = authors.length === 1 && teammates.length > 0 ? teammates : authors;
    const review = isLed
      ? await this.runReviewRound(handle, thread, work, completedSpecialists, reviewers, nextRound++)
      : NO_REVIEW;
    if (!review) return;
    const { parsedReviews, reviews, patches } = review;
    // A patch stays open until its section is revised: the owner then already had it in hand.
    let openPatches = patches;
    artifact = assembleArtifact(completedSpecialists, openPatches);

    // Optional bounded revision (hard cap = 1), only when a reviewer reported something to fix
    const hasFindings = parsedReviews.some(
      (r) => r.criticalGap || r.gaps.length > 0 || r.patchedSections.length > 0,
    );
    const reviseTexts =
      hasFindings && (plan.needsRevisionRound || parsedReviews.some((r) => r.criticalGap));
    // Nobody but the owner looks at a file again after this, so every problem in one is worth a try.
    const fixFiles = this.partsWithFileProblems(handle, work, completedSpecialists, parsedReviews);
    if ((reviseTexts || fixFiles.size > 0) && !handle.abortController.signal.aborted) {
      handle.phase = 'revision';
      const revisionItems = completedSpecialists.map((r) => r.item);
      const namedBy = (review: TeamReview) =>
        review.gaps.flatMap((gap) => sectionsNamedIn(gap, revisionItems)).map((item) => item.id);
      const named = new Set(parsedReviews.flatMap(namedBy));
      const patched = new Set(patches.flatMap((p) => (p.itemId ? [p.itemId] : [])));
      // A critical gap that names no section could be anywhere, so every section is revised.
      const everywhere = parsedReviews.some((r) => r.criticalGap && namedBy(r).length === 0);
      const wanted = everywhere ? new Set<string>() : named.size > 0 ? named : patched;
      const isWanted = (id: string) =>
        fixFiles.has(id) || (reviseTexts && (wanted.size === 0 || wanted.has(id)));
      const targets = results.flatMap((r, index) => (r?.ok && isWanted(r.item.id) ? [index] : []));
      const revisionRound = this.openTeamRound(handle, nextRound++, 'team_revision');
      unfinished.clear();
      toolsOf.clear();
      // A revised section may be the input of another one, so the order still holds here.
      await runInDependencyOrder({
        inputs: targets.map((index) =>
          dependencies.inputs[index]!.map((dep) => targets.indexOf(dep)).filter((i) => i >= 0),
        ),
        waitLimitMs,
        ownerMs: (position) => ownerMs(workItems[targets[position]!]!),
        run: async (position) => {
          if (handle.abortController.signal.aborted) return;
          const index = targets[position]!;
          const current = results[index]!;
          const revised = await runWorkItem(current.item, current.item.owner, {
            roundId: revisionRound.id,
            roundIndex: revisionRound.roundIndex,
            ...inputsFor(index),
            revision: { draft: current, sections: completedSpecialists, reviews, patches },
          });
          if (revised.ok) {
            const citations = uniteCitations(current.citations, revised.citations);
            const activity = keepMisfits(current.activity, revised.activity);
            results[index] = { ...revised, revised: true, citations, activity, notes: current.notes };
          }
        },
      });
      const rewritten = new Set(results.flatMap((r) => (r?.revised ? [r.item.id] : [])));
      openPatches = patches.filter((p) => p.itemId === null || !rewritten.has(p.itemId));
      artifact = assembleArtifact(deliverable(), openPatches);
      this.repo.updateRunArtifact(handle.runId, artifact);
      const { aborted } = handle.abortController.signal;
      this.closeTeamRound(handle, revisionRound, aborted ? 'aborted' : 'completed');
    }

    if (handle.abortController.signal.aborted) return this.finishStoppedTeam(handle);

    // Phase 4 — converge
    handle.phase = 'converge';
    this.announceCollaborateSteers(handle, 'converge');
    // A later retry of the final answer reads `degraded` to see whether the rest of the work was whole.
    const convergeRound = this.openTeamRound(handle, nextRound++, 'team_converge', {
      degraded: handle.degraded,
    });

    // Agents that failed earlier in the run are asked last.
    const others = fourFirst(participants.filter((p) => p !== lead));
    const writers = await this.usableAgents([
      lead,
      ...others.filter((p) => !failedAgents.has(p)),
      ...others.filter((p) => failedAgents.has(p)),
    ]);
    const convergeOutcome = await this.writeFinalAnswer({
      run: handle,
      thread,
      inputs: { ...work, participants, sections: deliverable(), openPatches, reviews },
      round: convergeRound,
      lead,
      writers,
      attachments: handle.attachments,
      signal: handle.abortController.signal,
      tracer: handle.tracer,
      handle,
    });
    if (convergeOutcome.agentId !== lead) handle.degraded = true;

    if (handle.abortController.signal.aborted || convergeOutcome.aborted) {
      return this.finishStoppedTeam(handle, convergeRound);
    }

    this.closeTeamRound(handle, convergeRound, convergeOutcome.ok ? 'completed' : 'failed');

    if (!convergeOutcome.ok) {
      handle.degraded = true;
      this.repo.updateRunArtifact(handle.runId, artifact);
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'team.converged',
        payload: { artifactMd: artifact, degraded: true },
      });
      await this.finalizeRunAndPostProcess(handle, 'completed_degraded', {
        assistantSample: artifact,
      });
      return;
    }

    this.recordFinalAnswer(handle, convergeOutcome);

    const finalStatus = handle.degraded ? 'completed_degraded' : 'completed';
    await this.finalizeRunAndPostProcess(handle, finalStatus, {
      assistantSample: convergeOutcome.cleanText,
      consensus: convergeOutcome.parsedVerdict?.consensus,
      hasPendingDecision: Boolean(
        convergeOutcome.parsedVerdict?.decision_card &&
          !convergeOutcome.parsedVerdict.decision_card.resolvedOptionId,
      ),
    });
  }

  /**
   * Escalates a completed single-model run into a collaborative team run,
   * carrying the original prompt and the existing answer as context.
   */
  async escalateRunToCollaborate(runId: string): Promise<RunRecord> {
    const source = this.repo.getRun(runId);
    if (!source) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This answer is no longer there.',
        status: 404,
      });
    }
    if (source.status !== 'completed' && source.status !== 'completed_degraded') {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'The team can start when this answer is finished.',
        status: 409,
      });
    }
    if (source.selectedAgents.length !== 1) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'The team can only take over an answer that one agent gave.',
        status: 400,
      });
    }

    const thread = this.repo.getThread(source.threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This conversation is no longer there.',
        status: 404,
      });
    }

    const active = this.repo.getActiveRun(source.threadId);
    if (active) {
      throw new RunConflictError(active);
    }

    const trigger = source.triggerMsgId ? this.repo.getMessage(source.triggerMsgId) : undefined;
    const replies = this.repo
      .listMessagesByRun(source.id)
      .filter((m) => m.role === 'assistant' && m.status === 'completed' && m.content.trim().length > 0);
    const prior = replies[replies.length - 1];
    const author = prior?.agentId ?? source.selectedAgents[0]!;
    const healthy = await listTeam(this.adapters, author);
    if (healthy.length < 2) {
      throw new AppError({
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message: 'A team needs at least two agents that are ready.',
        status: 422,
        retryable: false,
        actionHint: describeFirstBack(await this.adapters.getAllHealth()) ?? undefined,
      });
    }

    const started = await this.startRun({
      threadId: source.threadId,
      content: trigger?.content ?? 'Escalate the previous answer with a collaborative team.',
      mode: 'collaborate',
      routing: 'manual',
      selectedAgents: healthy,
      // The question may name the one agent that has answered it.
      fixedAgents: true,
      quality: source.quality,
      priorAnswerContext: prior
        ? `${isBuiltIn(author) ? agentName(author) : promptName(author)} previously answered:\n\n${withSources(prior.content, prior.citations)}`
        : null,
      escalateFromRunId: source.id,
      forkedFromRunId: source.id,
      extras: extrasToRepeat(source),
    });
    return started.run;
  }

  // ---------------------------------------------------------------------------
  // Mode 3: Relay
  // ---------------------------------------------------------------------------

  private async executeRelaySteps(
    handle: ActiveRunHandle,
    startIndex: number,
    completedSteps: FinishedRelayStep[],
    skippedSteps: SkippedRelayStepInfo[],
  ): Promise<void> {
    handle.phase = 'relay';
    if (await this.failIfThreadMissing(handle)) return;
    const thread = this.repo.getThread(handle.threadId)!;

    const steps = handle.relayConfig;
    if (steps.length === 0) {
      await this.finalizeRunAndPostProcess(handle, 'failed', {
        errorCode: ERROR_CODES.VALIDATION_ERROR,
        errorMessage: 'This relay has no steps.',
      });
      return;
    }

    for (let i = startIndex; i < steps.length; i++) {
      if (handle.abortController.signal.aborted) {
        await this.finalizeRunAndPostProcess(handle, 'aborted', {
          errorCode: ERROR_CODES.RUN_ABORTED,
          errorMessage: handle.stopReason ?? 'You stopped it.',
        });
        return;
      }

      const step = steps[i]!;
      const stepNumber = i + 1;
      handle.relayStepsLeft = steps.length - stepNumber;
      const steers = handle.pendingRelaySteers.splice(0, handle.pendingRelaySteers.length);
      if (steers.length > 0) {
        this.eventBus.publish({
          threadId: handle.threadId,
          runId: handle.runId,
          type: 'steer.applied',
          payload: {
            appliedTo: 'next_step',
            stepIndex: stepNumber,
            messageIds: steers.map((s) => s.messageId),
          },
        });
      }

      // Determine unique monotonic round index (in case of retries after paused_on_error)
      const existingRounds = this.repo.listRounds(handle.runId);
      const roundIndex = Math.max(stepNumber, (existingRounds[existingRounds.length - 1]?.roundIndex ?? 0) + 1);

      const round = this.repo.createRound({
        runId: handle.runId,
        roundIndex,
        roundKind: 'relay_step',
        status: 'running',
      });
      this.repo.updateRunStatus(handle.runId, 'running', { currentRound: stepNumber });
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'round.started',
        payload: {
          round,
          stepIndex: stepNumber,
          totalSteps: steps.length,
          agentId: step.agentId,
          role: step.role,
        },
      });

      const roundSpan = handle.tracer.startSpan('round.start', {
        attributes: { roundIndex, roundKind: 'relay_step', stepIndex: stepNumber, role: step.role },
      });

      const turn = this.buildRelayTurn(handle, thread, {
        steps,
        index: i,
        completedSteps,
        skippedSteps,
      });
      if (i === 0) {
        handle.needsCompaction = this.buildContextForThread(
          thread,
          handle.triggerPrompt,
          handle.runId,
        ).needsCompaction;
      }

      const msg = this.repo.createMessage({
        threadId: handle.threadId,
        runId: handle.runId,
        roundId: round.id,
        role: 'assistant',
        kind: 'relay_step',
        agentId: step.agentId,
        transportMode: this.adapters.getConfiguredTransport(step.agentId),
        modelId: this.adapters.getCapabilities(step.agentId).models[handle.quality],
        stepRoleLabel: step.role,
        status: 'streaming',
      });

      const outcome = await this.streamMessageWithAdapter({
        handle,
        runId: handle.runId,
        threadId: handle.threadId,
        roundId: round.id,
        roundIndex,
        roundKind: 'relay_step',
        message: msg,
        agentId: step.agentId,
        quality: handle.quality,
        ...turn,
        adoptSources: i === steps.length - 1,
        attachments: i === 0 ? handle.attachments : undefined,
        signal: handle.abortController.signal,
        tracer: handle.tracer,
      });

      await this.runAfterRoundHook(handle, roundIndex, 'relay_step', [outcome]);

      if (handle.abortController.signal.aborted) {
        this.repo.updateRoundStatus(round.id, 'aborted');
        this.eventBus.publish({
          threadId: handle.threadId,
          runId: handle.runId,
          type: 'round.completed',
          payload: { roundId: round.id, roundIndex, roundKind: 'relay_step', status: 'aborted' },
        });
        roundSpan.end({ status: 'error', errorCode: ERROR_CODES.RUN_ABORTED });
        await this.finalizeRunAndPostProcess(handle, 'aborted', {
          errorCode: ERROR_CODES.RUN_ABORTED,
          errorMessage: handle.stopReason ?? 'You stopped it.',
        });
        return;
      }

      if (!outcome.ok) {
        this.repo.updateRoundStatus(round.id, 'failed');
        this.eventBus.publish({
          threadId: handle.threadId,
          runId: handle.runId,
          type: 'round.completed',
          payload: {
            roundId: round.id,
            roundIndex,
            roundKind: 'relay_step',
            status: 'failed',
            stepIndex: stepNumber,
            agentId: step.agentId,
            errorCode: outcome.errorCode,
          },
        });
        roundSpan.end({ status: 'error', errorCode: outcome.errorCode });

        // Step 1 failure -> run fails directly (nothing to hand off)
        if (i === 0 && completedSteps.length === 0) {
          await this.finalizeRunAndPostProcess(handle, 'failed', {
            errorCode: outcome.errorCode ?? ERROR_CODES.PROVIDER_UNAVAILABLE,
            errorMessage: outcome.errorMessage ?? `${agentName(step.agentId)} could not do the first step.`,
          });
          return;
        }

        // Step k (k > 1) failure -> transition to `paused_on_error` for explicit Retry or Skip!
        if (handle.copy.isOpen) await handle.copy.end();
        // Whoever goes on with it later takes it again, and until then others may have it.
        await this.endMachineOf(handle);
        handle.settled = true;
        this.endOpenSteps(handle.runId);
        this.repo.updateRunStatus(handle.runId, 'paused_on_error', {
          currentRound: stepNumber,
          errorCode: outcome.errorCode ?? ERROR_CODES.INTERNAL_ERROR,
          errorMessage:
            outcome.errorMessage ?? `${agentName(step.agentId)} could not do step ${stepNumber}.`,
        });

        this.eventBus.publish({
          threadId: handle.threadId,
          runId: handle.runId,
          type: 'run.paused',
          payload: {
            runId: handle.runId,
            status: 'paused_on_error',
            failedStepIndex: stepNumber,
            failedAgentId: step.agentId,
            failedRole: step.role,
            errorCode: outcome.errorCode ?? ERROR_CODES.INTERNAL_ERROR,
            errorMessage: outcome.errorMessage ?? `${agentName(step.agentId)} could not do this step.`,
            actions: ['retry', 'skip'],
          },
        });

        await this.hooks.emitOnRunComplete({
          runId: handle.runId,
          threadId: handle.threadId,
          mode: handle.mode,
          status: 'paused_on_error',
          selectedAgents: handle.selectedAgents,
          durationMs: Date.now() - handle.startedAt,
          errorCode: outcome.errorCode ?? null,
          ...this.whoRests(step.agentId),
          timestamp: Date.now(),
        });
        return;
      }

      // Step succeeded
      this.repo.updateRoundStatus(round.id, 'completed');
      this.eventBus.publish({
        threadId: handle.threadId,
        runId: handle.runId,
        type: 'round.completed',
        payload: {
          roundId: round.id,
          roundIndex,
          roundKind: 'relay_step',
          status: 'completed',
          stepIndex: stepNumber,
          agentId: step.agentId,
          role: step.role,
        },
      });
      roundSpan.end({ status: 'ok' });

      completedSteps.push({
        stepIndex: stepNumber,
        agentId: step.agentId,
        role: step.role,
        content: outcome.cleanText,
        citations: outcome.message.citations,
      });
    }

    const finalStatus =
      handle.degraded || skippedSteps.length > 0 ? 'completed_degraded' : 'completed';
    const lastStep = completedSteps[completedSteps.length - 1];
    await this.finalizeRunAndPostProcess(handle, finalStatus, {
      assistantSample: lastStep?.content,
    });
  }

  private buildRelayTurn(
    notes: RunNotes,
    thread: ThreadRecord,
    opts: {
      steps: readonly RelayStepConfig[];
      index: number;
      completedSteps: readonly FinishedRelayStep[];
      skippedSteps: readonly SkippedRelayStepInfo[];
    },
  ): AgentTurn {
    const { steps, index, completedSteps } = opts;
    const step = steps[index]!;
    // Fresh 128-bit nonce per Relay step (never reused from earlier steps)
    const nonce = generateNonce();
    const { prompt, fit } = this.buildSharedPrompt(notes, thread, nonce, {
      readers: [step.agentId],
      texts: completedSteps.map((prev) => withSources(prev.content, prev.citations)),
      wholeInSmallRoom: completedSteps.length - 1,
      fence: (texts) =>
        texts.map((text, i) => {
          const prev = completedSteps[i]!;
          return fenceTaggedBlock(
            'prior_step',
            text,
            { index: String(prev.stepIndex), role: prev.role, agent: promptName(prev.agentId), nonce },
            { sanitizeUntrusted: true },
          );
        }),
    });
    const systemPrompt = buildRelaySystemPrompt({
      role: step.role,
      job: step.job,
      stepIndex: index + 1,
      totalSteps: steps.length,
      nonce,
      skippedPriorSteps: opts.skippedSteps,
    });
    return {
      systemPrompt: this.withSteerRule(notes, systemPrompt, nonce),
      prompt,
      fit,
      sources: uniteCitations(...completedSteps.map((prev) => prev.citations)),
    };
  }

  /** Whether a relay ended early and has finished steps that need not be written again. */
  canGoOn(run: RunRecord): boolean {
    return (
      run.mode === 'relay' &&
      endedEarly(run.status) &&
      this.loadRelaySteps(run).completedSteps.length > 0
    );
  }

  /**
   * Where a relay goes on that waits after a failed step or ended early. Read from what is stored, so
   * a restart in between changes nothing. Steps that the user left out stay left out.
   */
  private relayStateOf(run: RunRecord): RelayPausedState {
    const { steps, completedSteps } = this.loadRelaySteps(run);
    const next = Math.min(
      steps.length,
      Math.max(run.currentRound, (completedSteps.at(-1)?.stepIndex ?? 0) + 1),
    );
    const before = completedSteps.filter((step) => step.stepIndex < next);
    return {
      failedStepIndex: next - 1,
      relayConfig: steps,
      completedSteps: before,
      skippedSteps: steps
        .slice(0, next - 1)
        .map(({ role, agentId }, i) => ({ stepIndex: i + 1, role, agentId }))
        .filter((step) => !before.some((done) => done.stepIndex === step.stepIndex)),
      triggerPrompt: this.questionOf(run.id),
    };
  }

  // ===========================================================================
  // Core Adapter Streaming Helper
  // ===========================================================================

  private async streamMessageWithAdapter<TVerdict = unknown>(opts: {
    handle?: ActiveRunHandle;
    runId: string;
    threadId: string;
    roundId: string | null;
    roundIndex?: number;
    roundKind?: RoundKind;
    message: MessageRecord;
    agentId: ProviderId;
    quality: QualityTier;
    systemPrompt: string;
    prompt: string;
    /** Missing where the prompt goes to everybody as it is. */
    fit?: FitPrompt;
    attachments?: AttachmentRecord[];
    signal: AbortSignal;
    tracer: RunTracer;
    forceApiFallback?: boolean;
    neverPaid?: boolean;
    userInitiated?: boolean;
    retriedFromMessageId?: string;
    verdictSchema?: z.ZodType<TVerdict>;
    transformVerdict?: (verdict: TVerdict) => TVerdict;
    /** Sees to it that a final answer holds the finished work. Gets the text without its verdict. */
    completeAnswer?: (text: string) => string;
    /** Links that other agents found and that the prompt hands on. */
    sources?: readonly Citation[];
    /** True for a final answer, which lists the links it was given next to its own. */
    adoptSources?: boolean;
    /** For a turn without a handle. */
    copy?: RunCopy;
    /** True where the agent may suggest file changes. Everybody else only reads. */
    mayChange?: boolean;
    /** The part that is worked on, which says which files the agent needs. */
    part?: Pick<TeamPlanSubtask, 'title' | 'instructions' | 'files'>;
    /** Gets the tools of the turn, which know how long it has waited for the owner. */
    onTools?: (tools: TurnGateway) => void;
  }): Promise<AgentStreamOutcome<TVerdict>> {
    const msgController = new AbortController();
    const onParentAbort = () => msgController.abort();
    opts.signal.addEventListener('abort', onParentAbort, { once: true });
    if (opts.signal.aborted) {
      msgController.abort();
    }

    opts.handle?.messageAbortControllers.set(opts.message.id, msgController);

    this.eventBus.publish({
      threadId: opts.threadId,
      runId: opts.runId,
      type: 'message.started',
      payload: {
        message: opts.message,
        ...(opts.retriedFromMessageId ? { retriedFromMessageId: opts.retriedFromMessageId } : {}),
      },
    });

    const isLinked = !isBuiltIn(opts.agentId);
    if (isLinked) this.noteLinked(opts.runId, opts.agentId, { quality: opts.quality });
    const takesIn = this.adapters.roomOf(opts.agentId, opts.quality);
    const smallRoom = opts.fit ? takesIn : null;
    let missed: ReadonlySet<Missed> = new Set();
    const extras = readExtras(this.repo.getRun(opts.runId));
    // Only the user can send this one answer over the paid API after all. A paid model cannot use a workspace.
    const inMachine = accessOf(this.repo.getRun(opts.runId))?.machine !== undefined;
    const neverPaid = !opts.forceApiFallback && Boolean(opts.neverPaid || extras?.neverPaid || inMachine);
    const readiness = () => JSON.stringify(this.adapters.peekCircuit?.(opts.agentId));
    const readinessBefore = readiness();
    let startMs = Date.now();
    let waitsForPlace = false;
    /** Rounds that ended well. More than one only where files are changed. */
    let rounds = 0;
    let waitsSince: number | null = null;
    const onQueue = (waiting: boolean) => {
      const at = Date.now();
      if (rounds > 0) {
        // The answer began with its first round. Only this wait is not part of its time.
        if (waitsSince !== null) startMs += at - waitsSince;
        waitsSince = waiting ? at : null;
        return;
      }
      waitsForPlace = waiting;
      if (!waiting) startMs = at;
      this.repo.updateMessagePlace(opts.message.id, waiting, at);
      this.eventBus.publish({
        threadId: opts.threadId,
        runId: opts.runId,
        type: 'message.place',
        payload: {
          messageId: opts.message.id,
          agentId: opts.agentId,
          ...(waiting ? { queuedAt: at } : { gotPlaceAt: at }),
        },
      });
    };
    let content = '';
    let thinking = '';
    let ttftMs: number | undefined;
    let firstTokenEmitted = false;
    const usage: TokenUsage[] = [];
    const bill = new TurnBill(opts.agentId);
    const spendSoFar = isLinked ? new SpendSoFar(this.repo) : null;
    let succeeded = false;
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    let retryable = false;
    let resetsAtMs: number | undefined;
    let recorder: TurnRecorder | null = null;
    let folder: { path: string | null; name: string | null } = { path: null, name: null };
    /** Whether it may point at something worth remembering, and what it was told is remembered. Both count from its start on. */
    let recalled = this.toldOfMemory(opts, takesIn);
    const hidesTrailers = () => recalled.mayPoint || TRAILER_MESSAGE_KINDS.has(opts.message.kind);
    /** What the owner sees of an answer: without the blocks that only the app reads. */
    const cleaned = (text: string): string => {
      if (recalled.mayPoint) return extractRemember(text, this.questionOf(opts.runId)).cleanText;
      return hidesTrailers() ? stripTrailerBlocks(text) : text;
    };
    const copy = opts.copy ?? opts.handle?.copy;
    let turn: ChangeTurn | null = null;
    /** What the round that is going on has written, and how much of it is shown. */
    let answer = '';
    let shown = '';
    let thought = '';
    const whole: FileRef[] = [];
    let changesKept = false;
    let gateway: TurnGateway | null = null;
    let machine: MachineTurnOpen | null = null;
    /** Why the workspace ended before the answer did. */
    let machineEnded: MachineEnded | null = null;
    /** What came back from the project in it. */
    const broughtBack: ToolActivity[] = [];
    let isToldWithout = false;
    // A program may go on for some seconds after it was stopped, but nothing of it goes out any more.
    msgController.signal.addEventListener('abort', () => {
      gateway?.close();
      // Off at once. A program that does not end holds nothing up there.
      void machine?.close({ isStopped: true });
    }, { once: true });
    /** An agent that waits for the owner's yes does not work, so that time is not part of its answer. */
    const workedMs = (until = Date.now()) => until - startMs - (gateway?.ownerMs() ?? 0);
    const watch = new AccessWatch({
      settings: () => this.allowedNow(opts.runId, opts.agentId),
      isWaiting: () => waitsForPlace || waitsSince !== null,
      looks: this.folderLooks,
      turn: msgController,
    });

    const adapterSpan = opts.tracer.startSpan('adapter.spawn', {
      kind: 'client',
      attributes: {
        provider: opts.agentId,
        messageId: opts.message.id,
        quality: opts.quality,
        forceApiFallback: Boolean(opts.forceApiFallback),
      },
    });

    try {
      // Per-run budget guardrail
      const hasImages = Boolean(opts.attachments && opts.attachments.length > 0);
      if (
        opts.handle &&
        this.config.maxRunCostUsd > 0 &&
        opts.handle.runCostUsd >= this.config.maxRunCostUsd &&
        !neverPaid &&
        this.mayUsePaidApi(opts.agentId, hasImages, opts.forceApiFallback)
      ) {
        errorCode = ERROR_CODES.BUDGET_EXCEEDED;
        errorMessage = `The spend limit for one run ($${this.config.maxRunCostUsd.toFixed(2)}) for paid API use is reached.`;
      } else {
        const needsImageApiFallback =
          !neverPaid &&
          Boolean(opts.attachments && opts.attachments.length > 0) &&
          !this.adapters.getCapabilities(opts.agentId).supportsImages &&
          this.adapters.hasApiFallback(opts.agentId);
        const overApi = Boolean(opts.forceApiFallback || needsImageApiFallback);
        /** An answer that was meant for the workspace still comes when it goes without. It is told which pictures it does not see. */
        const cannotSee = inMachine && !overApi && !this.adapters.getCapabilities(opts.agentId).supportsImages;
        if (copy?.isOn && !overApi && this.usesFolder(opts.runId, opts.agentId)) {
          await untilStopped(copy.open(), msgController.signal);
          startMs = Date.now();
        }
        let userInitiated = Boolean(opts.userInitiated);
        let followUp: FollowUp | null = null;
        let cameFromApi = false;
        let mayThink = withoutBlocks('');
        const rights = { changes: false, text: false };

        try {
          for (;;) {
            // Asked again before every round, because the owner can lower a limit at any time.
            const { access, projectName } = this.turnAccess(opts.runId, opts.agentId, overApi, copy?.dir);
            if (access?.machine && !machine) {
              // Before the place for the program, so that whoever waits for a workspace holds none of those.
              machine = await this.machines.openTurn({
                threadId: opts.threadId, runId: opts.runId, messageId: opts.message.id, agent: opts.agentId, signal: msgController.signal,
                ...(this.isWithoutProject(opts.runId) ? { withoutProject: true } : {}),
              });
              if (machine) this.noteWithoutMachine(opts.runId, opts.agentId, null);
              // Whoever is not let in any more hears why in the next round.
              else if (this.agentsIn(opts.threadId).includes(opts.agentId)) this.leaveOutMachine(opts.runId);
              for (const notice of machine?.notices ?? []) this.publishNotice(opts, notice);
              machine?.signal.addEventListener('abort', () => {
                if (succeeded || msgController.signal.aborted) return;
                machineEnded = machine!.signal.reason as MachineEnded;
                msgController.abort();
              }, { once: true });
              startMs = Date.now();
              // This can have taken long, and the owner may have changed something meanwhile.
              continue;
            }
            if (machine && !access?.machine) {
              broughtBack.push(...((await machine.close())?.activity ?? []));
              machine = null;
            }
            if (!access?.machine && !overApi && !isToldWithout) {
              isToldWithout = true;
              const why = this.whyNotLetIn(opts.runId, opts.agentId);
              if (why) {
                const words = this.withoutMachineWords(opts.agentId, why);
                if (this.hasProject(opts.threadId)) this.noteWithoutMachine(opts.runId, opts.agentId, words);
                this.publishNotice(opts, words);
              }
            }
            const changes = opts.mayChange === true && access?.changes === true;
            const sentTexts = access?.text === true;
            if (!followUp) {
              turn = null;
              mayThink = withoutBlocks('');
              folder = { path: access?.projectDir ?? null, name: projectName };
              recorder = new TurnRecorder({
                secretGuardMode: this.config.secretGuardMode,
                projectDir: folder.path,
              });
              Object.assign(rights, { changes, text: sentTexts });
              gateway?.close();
              gateway = null;
              if (access?.connections) {
                gateway = await this.openTools(opts, access.connections, extras, (activity) =>
                  this.recordTurnSource(opts, recorder, { type: 'activity', activity }),
                );
              }
              if (gateway) opts.onTools?.(gateway);
              if (copy && (changes || sentTexts)) {
                turn = copy.startTurn({
                  messageId: opts.message.id,
                  agent: opts.agentId,
                  changes,
                  asText: sentTexts,
                  may: () =>
                    !msgController.signal.aborted &&
                    this.turnAccess(opts.runId, opts.agentId, overApi, copy.dir).access?.changes === true,
                });
                if (turn) mayThink = withoutBlocks(turn.rules);
              }
            } else if ((rights.changes && !changes) || (rights.text && !sentTexts)) {
              break;
            }

            // An own computer can need most of that time for one round, and its adapter knows how much.
            const isTimed = followUp !== null && this.config.wallTimeoutMs > 0 && !isLinked;
            const wallTimeoutMs = this.config.wallTimeoutMs - (isTimed ? workedMs() : 0);
            if (isTimed && wallTimeoutMs < MIN_ROUND_MS) break;
            // What the owner sent lies in the workspace. Whoever answers without it gets the files in the question.
            const filesInstead = inMachine && !machine && smallRoom === null ? this.filesInstead(opts.runId, opts.agentId) : [];
            const question = [...filesInstead, opts.prompt].join('\n\n');
            const again =
              changes && copy?.changed.some(({ by }) => by.some((b) => b.messageId === opts.retriedFromMessageId));
            const behind = [again ? EARLIER_CHANGES_NOTE : '', followUp?.prompt ?? ''];
            const reads = Boolean(access?.projectDir || sentTexts);
            const folderCopy = copy?.dir && reads && (!followUp || sentTexts) ? copy : null;
            let wholeFiles: readonly FileRef[] = [];
            /** What the agent is told about the project, in at most so many bytes. */
            const readFiles = (maxBytes: number): string => {
              const material = folderCopy?.material(
                {
                  agent: opts.agentId,
                  asText: sentTexts,
                  wanted: wantedFiles(folderCopy.changed, opts.agentId, opts.part?.files),
                  mentionedIn: [this.questionOf(opts.runId), opts.part?.title, opts.part?.instructions]
                    .filter(Boolean)
                    .join('\n'),
                },
                maxBytes,
              );
              wholeFiles = material?.whole ?? [];
              return material?.text ?? '';
            };
            // A further round only corrects file changes.
            const services: TurnGateway | null = !followUp && gateway?.facts.services.length ? gateway : null;
            const toolFacts: TurnGateway['facts'] | undefined = services?.facts;
            const tools = machine?.gateway ?? services;
            // Read again for every turn, so that a line that was deleted is gone at once.
            recalled = this.toldOfMemory(opts, takesIn);
            const systemPrompt = prependTurnFacts(instructionsFor(this.repo, { ...opts, ...recalled }), {
              now: new Date(this.clock.now()),
              zone: extras?.partOf?.task?.zone,
              web: access?.web ?? false,
              projectName,
              ...(changes ? { changes } : {}),
              ...(sentTexts ? { sentTexts } : {}),
              hasAttachedFiles: hasAttachedFiles(question),
              hasSources: (opts.sources?.length ?? 0) > 0,
              ...(toolFacts ? { tools: toolFacts } : {}),
              ...(machine ? { machine: machine.paragraph } : {}),
            });
            let texts: PromptTexts;
            if (opts.fit && smallRoom !== null) {
              const around: AroundQuestion = {
                ...(folderCopy ? { project: (tokens) => withinTokens(tokens, readFiles) } : {}),
                ...(followUp ? { askedFor: (tokens) => withinTokens(tokens, followUp!.shorterText) } : {}),
                before: [turn?.rules ?? ''],
                behind,
              };
              const small = this.fitToReader(opts, opts.fit, { systemPrompt, around, leftOut: recalled.leftOut > 0 }, smallRoom);
              if (followUp && !small.fits) break;
              texts = small.texts;
              missed = small.missed;
            } else {
              const prompt = [question, ...behind].filter(Boolean).join('\n\n');
              const room =
                this.roomForTexts(opts.agentId, prompt, turn?.rules ?? '') -
                Buffer.byteLength(followUp?.projectText ?? '') -
                this.takenByInstructions(this.repo.getRun(opts.runId), opts.threadId, [opts.agentId]);
              if (followUp && room < 0) break;
              const projectText = [readFiles(room), followUp?.projectText].filter(Boolean).join('\n\n');
              texts = {
                systemPrompt,
                prompt,
                ...(projectText ? { projectText } : {}),
                ...(turn?.rules ? { changeRules: turn.rules } : {}),
              };
            }
            // What an earlier round has cost is gone for this one.
            spendSoFar?.close(bill.paidUsd);
            const baseRequest: AdapterTurnRequest = {
              runId: opts.runId,
              threadId: opts.threadId,
              provider: opts.agentId,
              ...texts,
              // The paid API would only answer the question a second time.
              ...(followUp ? { planOnly: true } : {}),
              ...(access ? { access } : {}),
              quality: opts.quality,
              attachments: machine || cannotSee ? undefined : opts.attachments,
              maxOutputTokens: this.config.maxOutputTokens,
              maxBudgetUsd: isLinked ? this.budgetLeft((opts.handle?.runCostUsd ?? 0) + (bill.paidUsd ?? 0)) : this.config.maxRunCostUsd,
              wallTimeoutMs,
              stallTimeoutMs: this.config.stallTimeoutMs,
              signal: msgController.signal,
            };

            // Run `before_adapter_call` intercept hook
            const hookRes = await this.hooks.runBeforeAdapterCall({
              runId: opts.runId,
              threadId: opts.threadId,
              roundIndex: opts.roundIndex,
              roundKind: opts.roundKind,
              provider: opts.agentId,
              request: baseRequest,
            });

            if (hookRes.action === 'veto') {
              errorCode = hookRes.code;
              errorMessage = hookRes.message;
              retryable = Boolean(hookRes.retryable);
              break;
            }
            if (opts.handle?.userInitiatedAgent === opts.agentId) {
              userInitiated = true;
              opts.handle.userInitiatedAgent = null;
            }

            answer = '';
            shown = '';
            thought = '';
            // Kept apart, because looking through all of a long answer again with each piece of it takes ever longer.
            let hasShown = false;
            let hasThought = false;
            let ended = false;
            let outOfDate = false;
            let used: TokenUsage = {};
            const trailers = hidesTrailers() ? new TrailerFilter() : null;
            watch.use(access);
            const send = (kind: 'content' | 'thinking', text: string) =>
              this.eventBus.bufferDelta({
                threadId: opts.threadId,
                runId: opts.runId,
                roundId: opts.roundId,
                messageId: opts.message.id,
                agentId: opts.agentId,
                kind,
                text,
              });

            // Added after the hooks, because it holds a key.
            const request: AdapterTurnRequest = { ...hookRes.context.request, ...(tools ? { gateway: tools } : {}) };
            // What a hook has written cannot be built again.
            if (request.prompt !== baseRequest.prompt || request.systemPrompt !== systemPrompt) delete request.shorter;
            for await (const told of this.adapters.streamTurn({
              request,
              messageId: opts.message.id,
              forceApiFallback: overApi,
              neverPaid,
              userInitiated,
              // The owner may be waiting for this one, and for nothing that starts by itself.
              goesFirst: opts.userInitiated === true || (!extras?.partOf && !extras?.unattended),
              noAutoApi: opts.handle?.noAutoApi,
              onQueue,
              // It can wait for many minutes, and the owner may have taken something away or deleted a line meanwhile.
              stillFits: (): boolean => {
                const now = this.turnAccess(opts.runId, opts.agentId, overApi, copy?.dir).access;
                const facts = [now, services?.facts, this.toldOfMemory(opts, takesIn)];
                outOfDate = JSON.stringify(facts) !== JSON.stringify([access, toolFacts, recalled]);
                return !outOfDate;
              },
            })) {
              const ev = withoutZero(told);
              bill.add(ev);
              if (ev.type === 'usage') spendSoFar?.add(bill.paidUsd);
              if (ev.type === 'init') {
                // Whoever answers over the API was not told how to change files.
                cameFromApi = ev.transport === 'api';
                if (cameFromApi) watch.use(undefined);
              } else if (ev.type === 'stage') {
                // Loading a model can take minutes in which nobody works on the answer.
                if (ev.stage === 'reading' && this.stages.get(opts.message.id)?.stage === 'loading') onQueue(false);
                this.tellStage(opts, ev.stage);
              } else if (ev.type === 'thinking_delta') {
                if (ev.text) {
                  this.stages.delete(opts.message.id);
                  const text = mayThink.push(ev.text);
                  send('thinking', text && !hasThought && thinking.trim() ? `\n\n${text}` : text);
                  thought += ev.text;
                  hasThought ||= ev.text.trim() !== '';
                }
              } else if (ev.type === 'text_delta') {
                if (ev.text) {
                  this.stages.delete(opts.message.id);
                  if (!firstTokenEmitted) {
                    firstTokenEmitted = true;
                    ttftMs = workedMs();
                    opts.tracer.emit('adapter.first_token', {
                      parentSpanId: adapterSpan.spanId,
                      attributes: { provider: opts.agentId, ttftMs },
                    });
                  }
                  answer += ev.text;
                  const visible = turn && !cameFromApi ? turn.show(ev.text) : ev.text;
                  const text = trailers ? trailers.push(visible) : visible;
                  send('content', content.trim() && text.trim() && !hasShown ? `\n\n${text.trimStart()}` : text);
                  shown += visible;
                  hasShown ||= visible.trim() !== '';
                }
              } else if (ev.type === 'activity' || ev.type === 'citation') {
                this.recordTurnSource(opts, recorder, ev);
              } else if (ev.type === 'rate_limit') {
                opts.tracer.emit('adapter.rate_limit', {
                  parentSpanId: adapterSpan.spanId,
                  attributes: {
                    provider: opts.agentId,
                    status: ev.status,
                    rateLimitType: ev.rateLimitType ?? null,
                    resetsAtMs: ev.resetsAtMs ?? null,
                  },
                });
                if (ev.status === 'limited') {
                  this.eventBus.publish({
                    threadId: opts.threadId,
                    runId: opts.runId,
                    type: 'provider.status',
                    payload: {
                      provider: opts.agentId,
                      status: 'limited',
                      rateLimitType: ev.rateLimitType,
                      resetsAtMs: ev.resetsAtMs,
                      message: ev.message,
                    },
                  });
                }
              } else if (ev.type === 'usage') {
                used = mergeUsage(used, ev.usage);
                usage[rounds] = used;
              } else if (ev.type === 'done') {
                // Where the thoughts of a linked AI end can be clear only at the end. Its answer is shorter then.
                if (ev.fullText && (isLinked || ev.fullText.length >= answer.length)) {
                  answer = ev.fullText;
                }
                if (ev.thinking && ev.thinking.length >= thought.length) {
                  thought = ev.thinking;
                }
                if (ev.ttftMs !== undefined && rounds === 0) ttftMs = ev.ttftMs;
                if (ev.usage) {
                  used = mergeUsage(used, ev.usage);
                  usage[rounds] = used;
                }
                ended = true;
                watch.use(undefined);
                if (tools && !cameFromApi && !tools.wasAsked()) this.tellNotConnected(opts, machine !== null);
                if (!turn) succeeded = true;
              } else if (ev.type === 'error') {
                errorCode = ev.code;
                const isTooLong = smallRoom !== null && ev.code === ERROR_CODES.CONTEXT_BUDGET_EXCEEDED;
                errorMessage = (isTooLong && this.whatIsTooLong(opts, systemPrompt)) || ev.message;
                retryable = ev.retryable;
                resetsAtMs = ev.resetsAtMs;
              }
            }

            watch.use(undefined);
            if (outOfDate) continue;
            if (!turn) {
              if (!cameFromApi) whole.push(...wholeFiles);
              break;
            }
            if (!ended || errorCode || msgController.signal.aborted) break;
            if (!cameFromApi) whole.push(...wholeFiles);
            const taken = cameFromApi ? { shown: mayThink.whole(answer), followUp: null } : this.takeRound(turn, answer, shown, opts);
            content = (isLinked ? joinRounds : joinTexts)(content, taken.shown);
            thinking = joinTexts(thinking, mayThink.whole(thought));
            rounds += 1;
            succeeded = true;
            if (!taken.followUp) break;
            followUp = taken.followUp;
          }
        } catch (err) {
          // A further round never spoils the answer that is there already.
          if (rounds === 0 || msgController.signal.aborted) throw err;
          errorCode = ERROR_CODES.INTERNAL_ERROR;
        }

        if (turn && copy && succeeded && !cameFromApi && !msgController.signal.aborted) {
          const result = await copy.commit(turn, opts.agentId, msgController.signal);
          changesKept = result.changed.length > 0;
          recorder?.addChanges(result.activity);
          // An answer of nothing but blocks has no words of its own.
          if (!(hidesTrailers() ? extractTeamNotes(cleaned(content), undefined, opts.agentId).cleanText : content).trim()) {
            content = [describeResult(result), content.trim()].filter(Boolean).join('\n\n');
          }
          if (!content) {
            succeeded = false;
            if (!errorCode) {
              errorCode = ERROR_CODES.MODEL_NO_ANSWER;
              errorMessage = `${agentName(opts.agentId)} asked for files but did not write an answer.`;
              retryable = true;
            }
          }
        }
      }
    } catch (err) {
      if (msgController.signal.aborted) {
        errorCode = ERROR_CODES.RUN_ABORTED;
        errorMessage = 'Aborted';
      } else if (err instanceof AppError) {
        errorCode = err.code;
        errorMessage = err.message;
        retryable = err.retryable;
        resetsAtMs = err.resetsAtMs;
      } else {
        errorCode = ERROR_CODES.INTERNAL_ERROR;
        errorMessage = err instanceof Error ? err.message : String(err);
      }
    } finally {
      watch.stop();
      this.stages.delete(opts.message.id);
      gateway?.close();
      // What is finished there belongs to the answer, so it is fetched before the answer counts as over.
      broughtBack.push(...((await machine?.close({ isStopped: msgController.signal.aborted }))?.activity ?? []));
      if (broughtBack.length > 0) recorder?.addChanges(broughtBack);
      opts.signal.removeEventListener('abort', onParentAbort);
      opts.handle?.messageAbortControllers.delete(opts.message.id);
    }
    if (watch.taken === 'machine_away' || machineEnded) {
      ({ code: errorCode, message: errorMessage } = machineEnded ?? this.whyTaken(opts.runId));
      succeeded = false;
      retryable = true;
    } else if (watch.taken) {
      succeeded = false;
      errorCode = ERROR_CODES.ACCESS_LOWERED;
      errorMessage =
        watch.taken === 'folder_away'
          ? // After Retry the folder can be back, so the answer that follows may well have it.
            opts.handle
            ? FOLDER_AWAY
            : 'The project folder cannot be found. Its disk may be disconnected.'
          : `${agentName(opts.agentId)} was stopped, because something it was using was switched off or is not there any more.`;
      retryable = true;
    }

    if (rounds === 0) {
      content = turn ? shown : answer;
      thinking = turn ? withoutBlocks(turn.rules).whole(thought) : thought;
    } else if (msgController.signal.aborted && !changesKept) {
      succeeded = false;
    } else if (succeeded && errorCode) {
      // Only a further round went wrong. The answer before it is good.
      this.publishNotice(
        opts,
        `${agentName(opts.agentId)} could not finish a second try at its file changes, so you see its first answer.`,
      );
      errorCode = undefined;
      errorMessage = undefined;
      retryable = false;
      resetsAtMs = undefined;
    }
    const { inputTokens, outputTokens, cachedTokens } = addUsage(usage.filter(Boolean));
    let { costUsd } = addUsage(usage.filter(Boolean));

    content = withoutFolderPath(content, folder.path, folder.name);
    thinking = withoutFolderPath(thinking, folder.path, folder.name);

    // Stopped and failed API calls are billed too. Subscription turns only show their estimate.
    const paidUsd = bill.paidUsd;
    if (paidUsd) {
      costUsd = paidUsd;
      if (!spendSoFar) this.repo.addSpend(paidUsd);
      if (opts.handle) opts.handle.runCostUsd += paidUsd;
    }
    spendSoFar?.close(paidUsd);

    const latencyMs = waitsForPlace ? 0 : workedMs(waitsSince ?? undefined);
    const usageFacts = {
      inputTokens: inputTokens ?? null,
      outputTokens: outputTokens ?? null,
      cachedTokens: cachedTokens ?? null,
      ttftMs: ttftMs ?? null,
      latencyMs,
      // A price that is only assumed counts for the limits, but it is shown nowhere as if it were known.
      estimatedCostUsd: usage.some((round) => round?.costIsAssumed) ? null : (costUsd ?? null),
    };
    const displayText = cleaned(content);
    const usedSources = (text: string) => ({
      citations:
        opts.adoptSources && text.trim()
          ? citeAnswer(text, recorder?.citations ?? [], opts.sources ?? [])
          : (recorder?.citations ?? []),
      activity: recorder?.activity ?? [],
    });

    // Flush any buffered streaming deltas before finalizing
    this.eventBus.flush();

    if (readiness() !== readinessBefore) {
      this.publishProviderHealth(opts);
    }

    if (msgController.signal.aborted && !succeeded && !watch.taken && !machineEnded) {
      const finalized =
        this.repo.finalizeMessage(opts.message.id, {
          status: 'aborted',
          content: displayText,
          thinking,
          errorCode: ERROR_CODES.RUN_ABORTED,
          errorDetail: 'Stopped before completion',
          ...usageFacts,
          ...usedSources(displayText),
        }) ?? opts.message;

      this.eventBus.publish({
        threadId: opts.threadId,
        runId: opts.runId,
        type: 'message.done',
        payload: {
          message: finalized,
        },
      });
      adapterSpan.end({ status: 'error', errorCode: ERROR_CODES.RUN_ABORTED });

      return {
        ok: false,
        aborted: true,
        retryable: false,
        agentId: opts.agentId,
        message: finalized,
        rawText: content,
        cleanText: displayText,
        parsedVerdict: null,
        errorCode: ERROR_CODES.RUN_ABORTED,
        errorMessage: 'Aborted',
      };
    }

    if (succeeded && !errorCode && recalled.mayPoint && content.trim() && !displayText.trim()) {
      errorCode = ERROR_CODES.MODEL_NO_ANSWER;
      errorMessage = `${agentName(opts.agentId)} did not write an answer.`;
      retryable = true;
    }
    if (succeeded && !errorCode && FINAL_ANSWER_KINDS.has(opts.message.kind)) {
      const { cleanText } = extractVerdictTrailer(content, SynthesisVerdictSchema, undefined, opts.agentId);
      if (cleanText.trim().length === 0) {
        errorCode = ERROR_CODES.MODEL_NO_ANSWER;
        errorMessage = `${agentName(opts.agentId)} sent its verdict without writing an answer.`;
        retryable = true;
      }
    }
    if (succeeded && !errorCode && isLinked && PART_KINDS.has(opts.message.kind)) {
      const { title = '', instructions = '' } = opts.part ?? {};
      const part = { title, instructions, role: opts.message.stepRoleLabel ?? '' };
      const instead = sentInstead(extractTeamNotes(displayText).cleanText, opts.prompt, part);
      if (instead) {
        errorCode = ERROR_CODES.MODEL_NO_ANSWER;
        errorMessage = `${agentName(opts.agentId)} ${instead} without writing its part.`;
        retryable = true;
      }
    }

    if (succeeded && !errorCode) {
      let cleanText = displayText;
      let parsedVerdict: TVerdict | null = null;
      // Stored with the message: the verdict, or the plan or review that the text ended with.
      let trailer: unknown = null;
      const aliases = aliasesOf(entriesOf(readRunLinked(this.repo.getRun(opts.runId))).map(([id]) => id));

      if (opts.verdictSchema) {
        const extracted = extractVerdictTrailer(content, opts.verdictSchema, aliases, opts.agentId);
        cleanText = opts.completeAnswer?.(extracted.cleanText) ?? extracted.cleanText;
        parsedVerdict =
          extracted.verdict && opts.transformVerdict
            ? opts.transformVerdict(extracted.verdict)
            : extracted.verdict;
        // Whoever did not get the drafts whole cannot agree with them. The words of the comment still count.
        if (opts.message.kind === 'critique' && missed.has('texts')) parsedVerdict = null;
        trailer = parsedVerdict;
      } else if (opts.message.kind === 'subtask') {
        ({ cleanText, notes: trailer } = extractTeamNotes(content, aliases, opts.agentId));
      } else if (opts.message.kind === 'team_plan') {
        ({ cleanText, verdict: trailer } = extractFencedTrailer(
          content,
          'ai-collab-plan',
          TeamPlanSchema,
          aliases,
          opts.agentId,
        ));
      } else if (opts.message.kind === 'team_review') {
        ({ cleanText, verdict: trailer } = extractFencedTrailer(
          content,
          'ai-collab-review',
          TeamReviewSchema,
          undefined,
          opts.agentId,
        ));
      }

      const finalized =
        this.repo.finalizeMessage(opts.message.id, {
          status: 'completed',
          content: cleanText,
          thinking,
          parsedVerdictJson: trailer ? JSON.stringify(trailer) : null,
          ...usageFacts,
          ...usedSources(cleanText),
        }) ?? opts.message;

      this.eventBus.publish({
        threadId: opts.threadId,
        runId: opts.runId,
        type: 'message.done',
        payload: {
          message: finalized,
          ...(parsedVerdict ? { verdict: parsedVerdict } : {}),
        },
      });
      if (recalled.mayPoint) this.suggestToRemember(opts, content);

      adapterSpan.end({
        status: 'ok',
        attributes: {
          latencyMs,
          ttftMs: ttftMs ?? null,
          inputTokens: inputTokens ?? null,
          outputTokens: outputTokens ?? null,
          costUsd: costUsd ?? null,
        },
      });

      return {
        ok: true,
        aborted: false,
        retryable: false,
        agentId: opts.agentId,
        message: finalized,
        rawText: content,
        cleanText,
        parsedVerdict,
        whole,
      };
    }

    // Error outcome
    const finalCode = errorCode ?? ERROR_CODES.INTERNAL_ERROR;
    const finalDetail = sanitizePublicErrorDetail(
      errorMessage ?? 'Provider failed to produce a response.',
    );
    const actionHint = getActionHint(finalCode, opts.agentId, resetsAtMs);

    const finalized =
      this.repo.finalizeMessage(opts.message.id, {
        status: 'error',
        content: displayText,
        thinking,
        errorCode: finalCode,
        errorDetail: finalDetail,
        ...usageFacts,
        ...usedSources(displayText),
      }) ?? opts.message;

    this.eventBus.publish({
      threadId: opts.threadId,
      runId: opts.runId,
      type: 'message.done',
      payload: {
        message: finalized,
        retryable,
        actionHint,
        ...(resetsAtMs ? { resetsAtMs } : {}),
      },
    });

    adapterSpan.end({
      status: 'error',
      errorCode: finalCode,
      attributes: { latencyMs, retryable },
    });

    await this.hooks.emitOnError({
      runId: opts.runId,
      threadId: opts.threadId,
      provider: opts.agentId,
      code: finalCode,
      message: finalDetail,
      retryable,
      timestamp: Date.now(),
    });

    return {
      ok: false,
      aborted: false,
      retryable,
      agentId: opts.agentId,
      message: finalized,
      rawText: content,
      cleanText: displayText,
      parsedVerdict: null,
      errorCode: finalCode,
      errorMessage: finalDetail,
      resetsAtMs,
    };
  }

  /** Read when the run is created, because the user can change the switches while it is routed. */
  private snapshotAccess(
    threadId: string,
    agents: readonly ProviderId[],
    choice?: StartRunOptions['access'],
    ceiling?: RunCeiling,
    inMachine = false,
  ): RunAccessSnapshot | undefined {
    const thread = this.repo.getThread(threadId);
    const machine = inMachine ? this.machineHere(threadId) : undefined;
    if (choice?.withoutProject) delete machine?.project;
    return (
      thread &&
      snapshotRunAccess({
        repo: this.repo,
        adapters: this.adapters,
        config: this.config,
        thread: choice
          ? {
              webAccess: choice.web,
              workspaceId: choice.projectId,
              changeFiles: choice.changes === true,
              connections: inBoth(choice.connections, thread.connections),
            }
          : thread,
        agents,
        ceiling,
        ...(machine ? { machine } : {}),
      })
    );
  }

  /** The workspace of a conversation, where it is on and somebody may use it. */
  machineHere(threadId: string): MachineHere | undefined {
    const agents = this.whoMayUseMachine(threadId);
    const thread = agents.length > 0 ? this.repo.getThread(threadId) : undefined;
    if (!thread?.machine) return undefined;
    const project = this.projectIn(threadId);
    return { knowsYou: thread.machine.knowsYou, agents, ...(project ? { project } : {}) };
  }

  /**
   * The project whose copy is in the workspace of a conversation, or goes in with the next question. Not one that the owner has
   * taken off the list on the Mac since: its copy is taken out before the next answer begins there.
   */
  private projectIn(threadId: string): MachineProject | undefined {
    const here = this.machines.project.of(threadId);
    const folder = here && this.repo.getProject(here.project);
    if (!here || here.state === 'out' || (here.state === 'in' && !folder)) return undefined;
    return { id: here.project, name: here.name, suggests: here.suggests && folder?.changes === true };
  }

  /** Whom the owner lets into the workspace of a conversation now. Whoever may not read files gets into none with files of the owner. */
  private agentsIn(threadId: string): ProviderId[] {
    return this.machines.agentsFor(threadId).filter((id) => this.machines.project.mayWorkThere(threadId, id));
  }

  /** Its program is one that can, and does not cost anything there. */
  private canUseMachine(agent: ProviderId): boolean {
    return this.adapters.getCapabilities(agent).machine === 'yes' && !this.adapters.costsMoney(agent);
  }

  private whoMayUseMachine(threadId: string): ProviderId[] {
    return this.agentsIn(threadId).filter((id) => this.canUseMachine(id));
  }

  private whyNoMachine(threadId: string, agent: ProviderId): string {
    if (!isBuiltIn(agent)) return 'A linked AI cannot use one.';
    if (this.machines.overview().setup?.isOn === false) return 'Workspaces are switched off.';
    if (!this.machines.agentsFor(threadId).includes(agent)) return 'You have not let it use one.';
    if (this.adapters.costsMoney(agent)) return 'The paid API cannot use one.';
    return this.whyNotWithProject(threadId, agent) ?? 'It has to be updated first.';
  }

  /** Null: this agent is let in, or something else keeps it out. */
  private whyNotWithProject(threadId: string, agent: ProviderId): string | null {
    const here = this.machines.project.of(threadId);
    const isKeptOut = this.canUseMachine(agent) && this.machines.agentsFor(threadId).includes(agent) && !this.agentsIn(threadId).includes(agent);
    if (!here || !isKeptOut) return null;
    const unread = `and you have not let ${agentName(agent)} read files.`;
    return here.state === 'out' ? `“${here.name}” was in it, ${unread} Start fresh lets it in.` : `“${here.name}” is in it, ${unread}`;
  }

  /** Of a workspace that an agent may not go on in. A folder that is off the list on the Mac takes its copy along. */
  private whyTaken(runId: string): MachineEnded {
    const project = accessOf(this.repo.getRun(runId))?.machine?.project;
    return project && !this.repo.getProject(project.id) ? takenOut(project.name) : new MachineEnded('taken');
  }

  /** Whoever answers without the workspace does not know the project in it, so that is said at the answer as well. */
  private hasProject(threadId: string): boolean {
    const here = this.machines.project.of(threadId);
    return Boolean(here && here.state !== 'out');
  }

  /** Stays at the answer. Null: it has the workspace after all, as it can be when it is asked again. */
  private noteWithoutMachine(runId: string, agentId: ProviderId, words: string | null): void {
    const run = this.repo.getRun(runId);
    const { [agentId]: before, ...others } = (run?.configSnapshot.withoutMachine ?? {}) as AgentMap<string>;
    if (!run || (before ?? null) === words) return;
    this.repo.updateRunAgents(runId, run.selectedAgents, { ...run.configSnapshot, withoutMachine: words === null ? others : { ...others, [agentId]: words } });
  }

  private withoutMachineWords = (agent: ProviderId, why: string): string => `${agentName(agent)} answers without the workspace. ${why}`;

  /** What this agent changes in the project is shown to the owner. */
  private maySuggest(agent: ProviderId, project: MachineProject | undefined): boolean {
    const { files, changes } = this.repo.getAccessLimit(agent);
    return project?.suggests === true && files && changes;
  }

  /** Another project was chosen since this was asked, or it was asked without one. That goes in with the next question. */
  private isWithoutProject(runId: string): boolean {
    const run = this.repo.getRun(runId);
    const here = run && this.projectIn(run.threadId);
    return here !== undefined && accessOf(run)?.machine?.project?.id !== here.id;
  }

  /** Whoever tries a run again means the project of now, as with every new question. */
  private takeProjectOfNow(run: RunRecord, { withoutProject }: Pick<AccessChoice, 'withoutProject'> = {}): void {
    const access = accessOf(run);
    if (!access?.machine) return;
    const { project: before, ...machine } = access.machine;
    const project = withoutProject ? undefined : this.projectIn(run.threadId);
    if (JSON.stringify(before) === JSON.stringify(project)) return;
    const { projectPromptHash: _before, ...snapshot } = run.configSnapshot;
    this.repo.updateRunAgents(run.id, run.selectedAgents, {
      ...snapshot,
      ...(project ? { projectPromptHash: PROJECT_PROMPT_HASH } : {}),
      access: { ...access, machine: { ...machine, ...(project ? { project } : {}) } },
    });
  }

  /**
   * For an agent that was to have the workspace of its run and is not let in any more. Throws when only the project is missing
   * for which the question was meant. Null: there is nothing to say about it.
   */
  private whyNotLetIn(runId: string, agent: ProviderId): string | null {
    const run = this.repo.getRun(runId);
    const { machine, agents } = accessOf(run) ?? {};
    if (!run || !machine || !agents?.[agent]?.machine) return null;
    const { project } = machine;
    if (project && !this.repo.getProject(project.id) && this.agentsIn(run.threadId).includes(agent)) {
      throw new MachineEnded('project', projectMissingWords(project.name, 'gone'));
    }
    return this.whyNotWithProject(run.threadId, agent);
  }

  /** What was started in the workspace ends, and the next one who waits gets it. After a stop it goes off at once. */
  private async letGoOfMachine(runId: string, signal: AbortSignal): Promise<void> {
    try {
      await this.machines.endRun(runId, { isStopped: signal.aborted });
    } catch (err) {
      this.logger.warn('workspace_not_released', { runId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Once a run is settled, somebody may have gone on with it already, and has the workspace for that. */
  private async endMachineOf({ settled, runId, abortController }: ActiveRunHandle): Promise<void> {
    if (!settled) await this.letGoOfMachine(runId, abortController.signal);
  }

  private async takeMachineAlong(threadId: string): Promise<void> {
    try {
      await this.machines.removeLeft(threadId);
    } catch (err) {
      // The next start of the app tries again.
      this.logger.warn('workspace_not_deleted', { threadId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** The owner chose not to wait for the workspace, so this run goes on without it. */
  private leaveOutMachine(runId: string): void {
    const run = this.repo.getRun(runId);
    const access = accessOf(run);
    if (!run || !access?.machine) return;
    const { machine: _machine, agents, ...rest } = access;
    const without = Object.fromEntries(entriesOf(agents).map(([id, { machine: _own, ...own }]) => [id, own]));
    this.repo.updateRunAgents(runId, run.selectedAgents, { ...run.configSnapshot, access: { ...rest, agents: without } });
  }

  /** What a run may use, as it is stored with the run. */
  private accessFacts(
    ...choice: Parameters<typeof this.snapshotAccess>
  ): { access: RunAccessSnapshot | undefined; toolsPromptHash?: string; machinePromptHash?: string; projectPromptHash?: string } {
    const access = this.snapshotAccess(...choice);
    return {
      access,
      ...(access?.connections ? { toolsPromptHash: TOOLS_PROMPT_HASH } : {}),
      ...(access?.machine ? { machinePromptHash: MACHINE_PROMPT_HASH } : {}),
      ...(access?.machine?.project ? { projectPromptHash: PROJECT_PROMPT_HASH } : {}),
    };
  }

  /**
   * Which linked AIs are asked in a run and where they are, as it is stored with the run. One of them can get another
   * address or be removed later, and it has to stay true where a question went.
   */
  private linkedFacts(agents: readonly ProviderId[], quality: QualityTier): { linked?: RunLinked } {
    const known = linkedOnes(agents).flatMap((id) => {
      const ai = this.adapters.linkedOf(id);
      if (!ai) return [];
      const { name, short, place, placeName, settings } = ai;
      return [[id, { name, short, place, placeName, model: settings.models[quality] }] as const];
    });
    return known.length > 0 ? { linked: Object.fromEntries(known) } : {};
  }

  /** Whoever joins later is added, and so is what somebody did not get to read. */
  private noteLinked(runId: string, id: ProviderId, { quality, missed = [] }: { quality: QualityTier; missed?: readonly Missed[] }): void {
    const run = this.repo.getRun(runId);
    const now = this.linkedFacts([id], quality).linked?.[id];
    if (!run || !now) return;
    const before = readRunLinked(run);
    const all = [...new Set([...(before[id]?.missed ?? []), ...missed])];
    const next = { ...now, ...(all.length > 0 ? { missed: all } : {}) };
    if (JSON.stringify(before[id]) === JSON.stringify(next)) return;
    const linked = { ...before, [id]: next };
    this.repo.updateRunAgents(run.id, run.selectedAgents, { ...run.configSnapshot, linked });
  }

  /** What a linked AI may still cost in a run that has cost `runUsd`, by the limits for a run and for the day. Undefined: there is none. */
  private budgetLeft(runUsd: number): number | undefined {
    const { maxRunCostUsd, maxDailyCostUsd } = this.config;
    const left = [
      ...(maxRunCostUsd > 0 ? [maxRunCostUsd - runUsd] : []),
      ...(maxDailyCostUsd > 0 ? [maxDailyCostUsd - this.repo.getDailySpend().costUsd] : []),
    ];
    return left.length > 0 ? Math.max(0, Math.min(...left)) : undefined;
  }

  /**
   * The prompt of a linked AI, with everything that goes with it. Its server counts for itself, so the same can be had
   * again in less room until nothing is left that can go.
   */
  private fitToReader(
    turn: RunRef & { message: MessageRecord; agentId: ProviderId; quality: QualityTier; attachments?: AttachmentRecord[] },
    fit: FitPrompt,
    { systemPrompt, around, leftOut }: { systemPrompt: string; around: AroundQuestion; leftOut: boolean },
    room: number,
  ): { texts: PromptTexts; fits: boolean; missed: ReadonlySet<Missed> } {
    const taken = tokensOf(systemPrompt) + (turn.attachments?.length ?? 0) * PICTURE_TOKENS;
    const told = new Set<Missed>();
    const build = (tokens: number): FittedPrompt => {
      const fitted = fit(Math.min(this.config.contextBudgetTokens, tokens - taken), around);
      // The lines that did not fit are missing in the system prompt already.
      const missed: readonly Missed[] = leftOut ? ['notes', ...fitted.missed] : fitted.missed;
      const news = missed.filter((one) => !told.has(one));
      if (news.length > 0) {
        news.forEach((one) => told.add(one));
        this.noteLinked(turn.runId, turn.agentId, { quality: turn.quality, missed: [...told] });
        this.publishStage(turn, { missed: [...told] });
      }
      return fitted;
    };
    let sent = build(room);
    let tries = 0;
    const shorter = (tokens: number): Pick<AdapterTurnRequest, 'systemPrompt' | 'prompt'> | null => {
      tries += 1;
      // At last the question by itself, unless it is about the texts of teammates.
      const isAlone = tries === TRIES_WHEN_TOO_LONG && !fit(0, around).missed.includes('texts');
      const next = build(isAlone ? 0 : Math.min(tokens, (taken + tokensOf(sent.prompt)) * LESS_WHEN_TOO_LONG));
      if (next.prompt.length >= sent.prompt.length) return null;
      sent = next;
      return { systemPrompt, prompt: next.prompt };
    };
    return { texts: { systemPrompt, prompt: sent.prompt, shorter }, fits: sent.fits, missed: told };
  }

  /** A role or skill that takes more of the room than the question. Null: the words of the linked AI say enough. */
  private whatIsTooLong({ runId, agentId }: { runId: string; agentId: ProviderId }, systemPrompt: string): string | null {
    const texts = textsFor(readExtras(this.repo.getRun(runId))?.texts, agentId);
    const [longest] = texts.toSorted((a, b) => b.text.length - a.text.length);
    // Whoever only prepares or checks an answer got one line of it.
    if (!longest || longest.text.length > systemPrompt.length) return null;
    if (tokensOf(longest.text) < tokensOf(this.questionOf(runId))) return null;
    return `The ${longest.kind} “${longest.name}” is too long for ${agentName(agentId)}.`;
  }

  /** A conversation holds suggested changes to one folder at a time. */
  private assertFolderFree(threadId: string, access: RunAccessSnapshot | undefined): void {
    const folder = access?.changes && access.projectId ? this.repo.getProject(access.projectId) : undefined;
    if (folder?.changes) this.changes.assertMayUse(threadId, folder);
  }

  /** Not at the times of a scheduled task: its sheet has said so before the owner switched it on. */
  private mixNotice(run: RunRecord): string | null {
    const access = run.configSnapshot.access as RunAccessSnapshot | undefined;
    return access && !readExtras(run)?.partOf?.task ? mixNotice(access) : null;
  }

  /** What the owner should know about the text files that came with this message. */
  private fileNotices(run: RunRecord): string[] {
    const access = run.configSnapshot.access as RunAccessSnapshot | undefined;
    const { leftOut } = this.filesFor(run);
    const [first, ...more] = leftOut;
    return [
      ...(valuesOf(access?.agents ?? {}).some((agent) => agent.web) ? [WEB_AND_ATTACHED_NOTICE] : []),
      ...(first
        ? [
            `The agents no longer get "${first}"${more.length > 0 ? ` and ${more.length} more` : ''} from earlier, because the new files need the room.`,
          ]
        : []),
    ];
  }

  /** The text files that belong to a turn of this run: its own, and those of the messages before it. */
  private filesFor(run: RunRecord, runs = this.runsUpTo(run)): ConversationFiles {
    const questions = new Set([run, ...runs].map((r) => r.triggerMsgId));
    const elsewhere = this.machines.givenIn(run.threadId).filter(({ messageId }) => messageId !== null && questions.has(messageId));
    return {
      ...pickFiles(
        this.repo.listAttachmentsByThread(run.threadId).filter((a) => questions.has(a.messageId)),
        run.triggerMsgId,
        fileTextLimit(this.config.contextBudgetTokens),
      ),
      ...(elsewhere.length > 0 ? { elsewhere: [...new Set(elsewhere.map(({ name }) => name))] } : {}),
    };
  }

  /** For an answer that goes without the workspace of its run: the files as every other answer gets them. */
  private filesInstead(runId: string, agent: ProviderId): string[] {
    const run = this.repo.getRun(runId);
    if (!run) return [];
    const { elsewhere = [], ...files } = this.filesFor(run);
    const unseen = this.adapters.getCapabilities(agent).supportsImages ? [] : (this.attachmentsOf(run) ?? []).map(({ filename }) => filename);
    return fenceFiles({ ...files, elsewhere: [...elsewhere, ...unseen] });
  }

  private takeRound(
    turn: ChangeTurn,
    answer: string,
    shown: string,
    run: RunRef,
  ): ReturnType<ChangeTurn['take']> {
    try {
      return turn.take(answer);
    } catch (err) {
      this.logger.warn('file_changes_unreadable', { runId: run.runId, error: err instanceof Error ? err.name : 'unknown' });
      return { shown, followUp: null };
    }
  }

  /** How many bytes of file texts can come with this prompt. */
  private roomForTexts(agent: ProviderId, prompt: string, rules: string): number {
    if (agent !== 'antigravity' || this.adapters.getConfiguredTransport('antigravity') !== 'cli-oneshot') return Infinity;
    return MAX_ARGUMENT_PROMPT_BYTES - Buffer.byteLength(prompt) - Buffer.byteLength(rules);
  }

  /** The stored question that a run answers as well, in place of a new one. */
  private questionToShare({ threadId, extras }: StartRunOptions): MessageRecord | undefined {
    if (!extras?.sameQuestionAs) return undefined;
    const run = this.repo.getRun(extras.sameQuestionAs);
    const question = run?.threadId === threadId && run.triggerMsgId ? this.repo.getMessage(run.triggerMsgId) : undefined;
    if (question) return question;
    throw new AppError({
      code: ERROR_CODES.NOT_FOUND,
      message: 'The question was not saved. Write it again.',
      status: 404,
    });
  }

  /**
   * Whether these are words that the owner typed. The text of a button or a task that is put back into the message box and
   * sent unchanged is still not theirs.
   */
  private isTyped({ threadId, typed = false }: StartRunOptions, question: string): boolean {
    if (!typed) return false;
    const before = this.repo.listQuestionsLike(threadId, question).filter(({ content }) => sameWords(content, question));
    return before.length === 0 || before.some((earlier) => earlier.typed);
  }

  /** What is chosen in the conversation goes into the run, so that whatever comes later uses the same words. */
  private extrasFor({ threadId, extras }: StartRunOptions): RunExtras | undefined {
    const chosen = extras?.texts || extras?.partOf ? [] : chosenTexts(readChosenTexts(this.repo.db, threadId));
    return storedExtras({ ...extras, texts: extras?.texts ?? chosen });
  }

  /** The results that reached a run only in part, by their titles. */
  shortenedResults(runId: string): string[] {
    const run = this.repo.getRun(runId);
    const thread = run && this.repo.getThread(run.threadId);
    return thread ? this.buildDirectTurn(run, thread, run.selectedAgents).shortened : [];
  }

  private questionOf(runId: string): string {
    const id = this.repo.getRun(runId)?.triggerMsgId;
    return (id && this.repo.getMessage(id)?.content) || '';
  }

  /** Whether the agent would read the copy of the project folder, and so whether one is needed. */
  private usesFolder(runId: string, agent: ProviderId): boolean {
    const { access } = this.turnAccess(runId, agent, false, COPY_TO_COME);
    return Boolean(access?.projectDir || access?.changes || access?.text);
  }

  /** What an agent that is at work may still use by the owner's settings of now, and where its folder is. */
  private allowedNow(runId: string, agent: ProviderId): { access: TurnAccess | undefined; folder: string | null } {
    const run = this.repo.getRun(runId);
    const snapshot = accessOf(run);
    const { repo, adapters, config } = this;
    const machineAgents = this.machineAgentsOf(run);
    return {
      access: resolveTurnAccess({ repo, adapters, config, snapshot, agent, copyDir: COPY_TO_COME, settingsOnly: true, machineAgents }),
      folder: (snapshot?.projectId && repo.getProject(snapshot.projectId)?.path) || null,
    };
  }

  /** What the agent may use on the turn that starts now, checked against the owner's current limits. */
  private turnAccess(
    runId: string,
    agent: ProviderId,
    overApi: boolean,
    copyDir: string | null = null,
  ): { access: TurnAccess | undefined; projectName: string | null } {
    const run = this.repo.getRun(runId);
    const snapshot = accessOf(run);
    // The API adapters have no tools, whatever the agent's own CLI could do.
    const access = overApi
      ? undefined
      : resolveTurnAccess({
          repo: this.repo,
          adapters: this.adapters,
          config: this.config,
          snapshot,
          agent,
          copyDir,
          machineAgents: this.machineAgentsOf(run),
        });
    return { access, projectName: access?.projectDir || access?.text ? (snapshot?.projectName ?? '') : null };
  }

  /** Who may use the workspace of a run now. Nobody is looked up for a run without one. */
  private machineAgentsOf(run: RunRecord | undefined): readonly ProviderId[] {
    return run && accessOf(run)?.machine ? this.agentsIn(run.threadId) : [];
  }

  /** In a relay of a saved team others of it do the steps of an agent that is not ready. */
  private async coverMissingAgents(
    relayConfig: RelayStepConfig[],
    leftOut: LeftOut[] = [],
  ): Promise<{ steps: RelayStepConfig[]; leftOut: LeftOut[] }> {
    const inTeam = relayConfig.map((step) => step.agentId);
    const ready = (await listRoutableProviders(this.adapters, null, inTeam)).map((p) => p.id);
    const { steps, standIns } = coverMissingSteps(relayConfig, ready);
    const covered = [...standIns].map(async ([agent, by]): Promise<LeftOut> => {
      const known = leftOut.find((one) => one.agent === agent);
      const reason = known ?? whyNotReady(await this.adapters.getHealth(agent)) ?? { why: 'rest' };
      return { ...reason, agent, standIns: by };
    });
    return {
      steps,
      leftOut: [...leftOut.filter((one) => !standIns.has(one.agent)), ...(await Promise.all(covered))],
    };
  }

  /** What each of these agents can use in the run, for the teammates who plan and judge its work. */
  private teamAccess(
    run: Pick<ActiveRunHandle, 'runId' | 'copy'>,
    agents: readonly ProviderId[],
  ): TeamAccess {
    const snapshot = this.repo.getRun(run.runId)?.configSnapshot.access as RunAccessSnapshot | undefined;
    return Object.fromEntries(
      agents.map((id) => {
        const access = asRunAccess(this.turnAccess(run.runId, id, false, run.copy.expectedDir).access);
        const services = snapshot?.connections?.filter((one) => access.connections?.includes(one.id)).map(({ name }) => plainName(name));
        return [id, { ...access, ...(services?.length ? { services } : {}) }];
      }),
    );
  }

  /**
   * Several whole answers at once would all change the same files in their own way, so only one of them may: that of
   * whoever joins them, else the first that can.
   */
  private filesChangedBy<T extends Pick<WorkItemRecord, 'owner'>>(
    run: Pick<ActiveRunHandle, 'runId' | 'copy'>,
    items: readonly T[],
  ): T | undefined {
    const access = this.teamAccess(run, items.map(({ owner }) => owner));
    const able = items.filter(({ owner }) => access[owner]?.changes);
    const joins = this.repo.getRun(run.runId)?.moderatorAgent;
    return able.find(({ owner }) => owner === joins) ?? able[0];
  }

  private mayWriteFiles(
    run: Pick<ActiveRunHandle, 'runId' | 'copy'>,
    items: readonly WorkItemRecord[],
    item: WorkItemRecord,
  ): boolean {
    return !answersWhole(item) || this.filesChangedBy(run, items)?.id === item.id;
  }

  /** What an agent may use that takes over in this run, under the owner's limits of now. */
  private accessIfChosen(runId: string, agent: ProviderId): RunAgentAccess {
    const run = this.repo.getRun(runId);
    const snapshot = accessOf(run);
    if (!snapshot) return asRunAccess(undefined);
    const machineAgents = this.machineAgentsOf(run);
    return accessInRun({ repo: this.repo, adapters: this.adapters, config: this.config, snapshot, agent, machineAgents });
  }

  /** An agent that the user puts on a part of a running team may do there what the conversation allows. */
  private letIn(handle: ActiveRunHandle, agent: ProviderId): void {
    const run = this.repo.getRun(handle.runId);
    const access = run?.configSnapshot.access as RunAccessSnapshot | undefined;
    if (!run || !handle.copy.isOn || !access || access.agents[agent]) return;
    const agents = { ...access.agents, [agent]: this.accessIfChosen(handle.runId, agent) };
    this.repo.updateRunAgents(run.id, run.selectedAgents, { ...run.configSnapshot, access: { ...access, agents } });
  }

  /** The way of this turn to the owner's connections, or null when there is nothing in them for it. */
  private async openTools(
    turn: { threadId: string; runId: string; agentId: ProviderId; message: MessageRecord; mayChange?: boolean; userInitiated?: boolean },
    connections: readonly string[],
    extras: RunExtras | undefined,
    onActivity: (activity: ToolActivity) => void,
  ): Promise<TurnGateway | null> {
    const { threadId, runId, agentId: agent, message } = turn;
    // Whoever asks for an answer of a scheduled task again is there, and what it may do alone is not for them.
    const unattended = extras?.unattended === true && !turn.userInitiated;
    try {
      const gateway = await this.connections.open({
        threadId,
        runId,
        messageId: message.id,
        agent,
        connections,
        // Where several agents work on the same thing, none of them changes anything.
        may: turn.mayChange || message.kind === 'relay_step' ? 'act' : 'look',
        unattended,
        ...(unattended ? { ceiling: extras.ceiling?.[agent]?.tools ?? [] } : {}),
        onActivity,
      });
      if (gateway?.leftOut?.length) this.tellLeftOut(turn, gateway.leftOut);
      return gateway;
    } catch (err) {
      this.logger.warn('connections_not_opened', { runId, error: err instanceof Error ? err.message : String(err) });
      this.tellNotConnected(turn);
      return null;
    }
  }

  /** Once for each agent of a run, also when it writes several times. */
  private tellLeftOut({ runId, threadId, agentId }: RunRef & { agentId: ProviderId }, tools: readonly string[]): void {
    const key = `${runId} ${agentId}`;
    if (this.toldLeftOut.has(key)) return;
    this.toldLeftOut.add(key);
    const more = tools.length > 3 ? ` and ${tools.length - 3} more` : '';
    this.publishNotice(
      { runId, threadId },
      `${agentName(agentId)} cannot take all the tools of your connections at once. It does without ${tools.slice(0, 3).join('; ')}${more}. Switch off those that you do not need.`,
    );
  }

  private tellNotConnected(turn: RunRef & { agentId: ProviderId }, isMachine = false): void {
    const name = agentName(turn.agentId);
    const [what, it] = isMachine ? ['the workspace', 'it'] : ['your connections', 'them'];
    this.publishNotice(turn, `${name} could not reach ${what} and answered without ${it}.`);
  }

  /**
   * Ends the steps in connections that a run left open. Before the run counts as over, because it can begin again right
   * after that.
   */
  private endOpenSteps(runId: string): void {
    try {
      this.connections.endRun(runId);
    } catch (err) {
      this.logger.warn('connection_steps_not_ended', { runId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Stores and announces one thing an agent used, so a reload in the middle of a turn shows it too. */
  private recordTurnSource(
    target: { threadId: string; runId: string; agentId: ProviderId; message: MessageRecord },
    recorder: TurnRecorder | null,
    ev: Extract<AdapterEvent, { type: 'activity' | 'citation' }>,
  ): void {
    const entry =
      ev.type === 'activity'
        ? { activity: recorder?.addActivity(ev.activity) }
        : { citation: recorder?.addCitation(ev.citation) };
    if (!recorder || !(entry.activity ?? entry.citation)) return;
    const { id } = target.message;
    const stored = this.repo.getMessage(id);
    // A step in a connected service can end after its answer did, and that one has chosen its links already.
    const citations = stored?.status === 'streaming' ? recorder.citations : (stored?.citations ?? []);
    this.repo.updateMessageSources(id, { citations, activity: recorder.activity });
    this.eventBus.publish({
      threadId: target.threadId,
      runId: target.runId,
      type: 'message.activity',
      payload: { messageId: target.message.id, agentId: target.agentId, ...entry },
    });
  }

  // ===========================================================================
  // Helpers: Context Assembly, Finalization, Auto-Title, Rolling Compaction
  // ===========================================================================

  private holdBackgroundTurnLock(run: RunRecord): (opts?: { announce: boolean }) => void {
    const previousStatus = run.status;
    const previousFinishedAt = run.finishedAt;
    const previousErrorCode = run.errorCode;
    const previousErrorMessage = run.errorMessage;
    const alreadyActive =
      previousStatus === 'queued' ||
      previousStatus === 'running' ||
      previousStatus === 'waiting_steer' ||
      previousStatus === 'paused_on_error';

    if (!alreadyActive) {
      this.repo.updateRunStatus(run.id, 'running', {
        finishedAt: null,
        errorCode: null,
        errorMessage: null,
      });
    }

    return ({ announce } = { announce: false }) => {
      if (alreadyActive) return;
      if (this.runInProgress(run.id)) return;
      this.endOpenSteps(run.id);
      const current = this.repo.getRun(run.id);
      if (!current || current.status !== 'running') return;
      this.repo.updateRunStatus(run.id, previousStatus, {
        finishedAt: previousFinishedAt,
        errorCode: previousErrorCode,
        errorMessage: previousErrorMessage,
      });
      if (!announce) return;
      // A page that was loaded meanwhile shows the run as running and has to hear that it is not.
      this.publishRunSettled(run.id);
    };
  }

  /** Announces how a finished run stands after another turn in it, with everything that changed. */
  private publishRunSettled(runId: string, facts: Record<string, unknown> = {}): void {
    const run = this.repo.getRun(runId);
    if (!run) return;
    this.eventBus.publish({
      threadId: run.threadId,
      runId,
      type: 'run.completed',
      payload: { runId, status: run.status, ...facts, run },
    });
  }

  private persistNextRoundSteer(
    runId: string,
    steer: PendingSteer,
    handle?: ActiveRunHandle,
  ): void {
    if (handle && !handle.pendingNextRoundSteers.some((s) => s.messageId === steer.messageId)) {
      handle.pendingNextRoundSteers.push(steer);
    }
    const existing = this.pendingNextRoundSteersByRun.get(runId) ?? [];
    if (!existing.some((s) => s.messageId === steer.messageId)) {
      existing.push(steer);
      this.pendingNextRoundSteersByRun.set(runId, existing);
    }
  }

  private persistHandleNextRoundSteers(handle: ActiveRunHandle): void {
    for (const steer of handle.pendingNextRoundSteers) {
      this.persistNextRoundSteer(handle.runId, steer);
    }
  }

  private takePersistedNextRoundSteers(runId: string, handle: ActiveRunHandle): PendingSteer[] {
    const merged: PendingSteer[] = [];
    const seen = new Set<string>();
    const push = (steer: PendingSteer) => {
      if (seen.has(steer.messageId)) return;
      seen.add(steer.messageId);
      merged.push(steer);
    };

    for (const steer of handle.pendingNextRoundSteers.splice(0, handle.pendingNextRoundSteers.length)) {
      push(steer);
    }
    for (const steer of this.pendingNextRoundSteersByRun.get(runId) ?? []) {
      push(steer);
    }
    this.pendingNextRoundSteersByRun.delete(runId);

    const events = this.repo.listEventsForRun(runId);
    const appliedIds = new Set<string>();
    for (const ev of events) {
      if (ev.type !== 'steer.applied') continue;
      const ids = ev.payload.messageIds;
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === 'string') appliedIds.add(id);
        }
      }
      if (typeof ev.payload.messageId === 'string') {
        appliedIds.add(ev.payload.messageId);
      }
    }
    for (const ev of events) {
      if (ev.type !== 'steer.queued') continue;
      const messageId = typeof ev.payload.messageId === 'string' ? ev.payload.messageId : null;
      if (!messageId || appliedIds.has(messageId) || seen.has(messageId)) continue;
      const msg = this.repo.getMessage(messageId);
      if (!msg) continue;
      push({ messageId, content: msg.content });
    }

    return merged;
  }

  /** The notes a run already carries when it is started again, and those that were sent to the parts before it. */
  private loadRunSteers(runId: string): PendingSteer[] {
    return [...this.earlierNotes(runId), ...this.notesTo(runId)];
  }

  private earlierNotes(runId: string): PendingSteer[] {
    return (readExtras(this.repo.getRun(runId))?.notesFrom ?? []).flatMap((id) => this.notesTo(id));
  }

  /** An interrupt is not a note. */
  private notesTo(runId: string): PendingSteer[] {
    const notes = this.repo
      .listMessagesByRun(runId)
      .filter((m) => m.role === 'user' && m.kind === 'interjection');
    if (notes.length === 0) return [];
    const interrupts = new Set(
      this.repo
        .listEventsForRun(runId)
        .filter((ev) => ev.type === 'steer.applied' && ev.payload.appliedTo === 'interrupt')
        .map((ev) => ev.payload.messageId),
    );
    return notes
      .filter((m) => !interrupts.has(m.id))
      .map((m) => ({ messageId: m.id, content: m.content }));
  }

  /** Adds the rule that makes `<user_steer>` binding, when the user has sent this run a note. */
  private withSteerRule(notes: Pick<RunNotes, 'userSteers'>, systemPrompt: string, nonce: string): string {
    return notes.userSteers.length > 0 ? appendUserSteerRule(systemPrompt, nonce) : systemPrompt;
  }

  private materialFor(
    notes: RunNotes,
    drafts: readonly PeerDraftInput[],
    critiques: readonly CouncilCritique[],
    previous: string | null,
  ): AnswerMaterial {
    return {
      request: [notes.triggerPrompt, ...notes.userSteers.map((s) => s.content)].join('\n'),
      drafts,
      verdicts: critiques.map((c) => c.verdict),
      previous,
    };
  }

  /**
   * The drafts, the critiques and the final answer before this one, in this order. The text that
   * the finished work is built on comes whole, because the writer cannot write out what it lacks.
   */
  private finalAnswerTexts(
    material: AnswerMaterial,
    blocks: ReadonlyArray<{ id: string; labels: string; text: string }>,
    nonce: string,
  ): { texts: string[]; whole: number; fence: (texts: string[]) => string[] } {
    const whole = [...blocks.map((b) => b.text), ...(material.previous ? [material.previous] : [])];
    const start = pickStartingPoint(material);
    return {
      texts: whole,
      whole: start === 'previous' ? blocks.length : start ? material.drafts.indexOf(start) : -1,
      fence: (texts) => [
        ...texts.map((text, i) => {
          const block = blocks[i];
          return block
            ? fencePeerOutput(block.id, nonce, text, block.labels)
            : fenceWithNonce('previous_synthesis', nonce, text);
        }),
        ...(texts.some((text, i) => text !== whole[i]) ? [buildCouncilShortenedNote()] : []),
      ],
    };
  }

  /** The `labels` attribute for a critique's block; empty when its author used real names. */
  private critiqueLabels(
    { anonymizePeers }: CouncilConfig,
    critique: CouncilCritique,
    nameOf: (agentId: ProviderId) => string,
  ): string {
    return anonymizePeers ? describeProposalLabels(critique.labelToAgent, nameOf) : '';
  }

  /**
   * What agents get that answer by themselves, also in the first round of a council. A part of a
   * workflow also gets the notes to the parts before it.
   */
  private buildDirectTurn(
    run: RunRecord,
    thread: ThreadRecord,
    readers: readonly ProviderId[],
    systemPrompt = (agentId: ProviderId) => buildDirectSystemPrompt({ agentId, quality: run.quality }),
  ) {
    const question = this.questionOf(run.id);
    if (!readExtras(run)) {
      const build = (budget?: number) => this.buildContextForThread(thread, question, run.id, [], undefined, budget);
      const isTold = this.takenByInstructions(run, thread.id, whoShares(readers)) > 0;
      return { ...(isTold ? this.asOneArgument(run, thread.id, readers, build) : build()), systemPrompt };
    }

    const nonce = generateNonce();
    const notes = { runId: run.id, triggerPrompt: question, userSteers: this.earlierNotes(run.id) };
    return {
      ...this.buildSharedContext(notes, thread, nonce, { readers, texts: [], fence: () => [] }),
      systemPrompt: (agentId: ProviderId) => this.withSteerRule(notes, systemPrompt(agentId), nonce),
    };
  }

  /**
   * Builds the prompt of a phase that reads other agents' text. The text stays whole while
   * the context budget allows, after a share of it is set aside for earlier turns. The
   * user's notes come last.
   */
  private buildSharedPrompt(
    ...args: Parameters<OrchestrationEngine['buildSharedContext']>
  ): Pick<AgentTurn, 'prompt'> & { fit: FitPrompt } {
    const { prompt, fit } = this.buildSharedContext(...args);
    return { prompt, fit };
  }

  private buildSharedContext(
    notes: Omit<RunNotes, 'copy'>,
    thread: ThreadRecord,
    nonce: string,
    opts: {
      /** Every agent that may be sent this prompt. */
      readers: readonly ProviderId[];
      /** What other agents wrote; trimmed together when it does not fit. */
      texts: readonly string[];
      /** The index of the text that is trimmed last. */
      whole?: number;
      /** The same where only a linked AI needs it, because its room is so much smaller. */
      wholeInSmallRoom?: number;
      /** Fences the texts, which arrive in the same order. */
      fence: (texts: string[]) => string[];
      before?: readonly string[];
      after?: readonly string[];
    },
  ): RunContext {
    const before = opts.before ?? [];
    const after = [...(opts.after ?? [])];
    if (notes.userSteers.length > 0) {
      after.push(
        buildUserSteerBlock(
          notes.userSteers.map((s) => s.content),
          nonce,
        ),
      );
    }
    const build = (budget: number): RunContext => {
      const assemble = (blocks: string[]) =>
        this.buildContextForThread(
          thread,
          notes.triggerPrompt,
          notes.runId,
          [...before, ...blocks, ...after],
          nonce,
          budget,
        );
      const base = assemble([]);
      const reserved = Math.min(base.historyTokens, Math.floor(budget * HISTORY_RESERVE_RATIO));
      const free = budget - base.staticTokens - base.volatileTokens - reserved;
      const texts = fitTexts(
        opts.texts,
        free * 4 - (opts.texts.length + 1) * FENCE_OVERHEAD_CHARS,
        opts.whole,
      );
      return assemble(opts.fence(texts));
    };
    const fit = this.fitFor(thread, notes.triggerPrompt, notes.runId, nonce, {
      texts: opts.texts,
      whole: opts.whole ?? opts.wholeInSmallRoom,
      fence: opts.fence,
      before,
      after,
    });

    return { ...this.asOneArgument(this.repo.getRun(notes.runId), thread.id, opts.readers, build), fit };
  }

  /** The Antigravity CLI takes its prompt as an argument, which the system limits in bytes. */
  private asOneArgument<Built extends AssembledContext>(
    run: RunRecord | undefined,
    threadId: string,
    readers: readonly ProviderId[],
    build: (budget: number) => Built,
  ): Built {
    const maxBytes = MAX_ARGUMENT_PROMPT_BYTES - this.takenByInstructions(run, threadId, whoShares(readers));
    let budget = this.contextBudgetOf(run, threadId);
    let context = build(budget);
    if (
      readers.includes('antigravity') &&
      this.adapters.getConfiguredTransport('antigravity') === 'cli-oneshot'
    ) {
      for (let attempt = 0; attempt < MAX_ARGUMENT_FIT_ATTEMPTS; attempt++) {
        const bytes = Buffer.byteLength(context.prompt);
        if (bytes <= maxBytes) break;
        const used = Math.min(budget, Math.ceil(context.prompt.length / 4));
        budget = Math.floor(used * (maxBytes / bytes) * 0.95);
        context = build(budget);
      }
    }
    return context;
  }

  /** A prompt that is built again only while it is sent is checked there. */
  private guardFit(fit: FitPrompt): FitPrompt {
    return (room, around) => {
      const fitted = fit(room, around);
      return { ...fitted, prompt: applySecretGuardToStoredText(fitted.prompt, this.config.secretGuardMode).text };
    };
  }

  /**
   * Builds a prompt for one linked AI, only when it is needed. It is fitted to that reader alone, so what the four get
   * stays the same whoever else takes part.
   */
  private fitFor(
    thread: ThreadRecord,
    question: string,
    runId: string,
    nonce: string | undefined,
    { texts = [], whole, fence = () => [], before = [], after = [] }: Partial<ReadingMatter> = {},
  ): FitPrompt {
    return (room, around) => {
      const run = this.repo.getRun(runId);
      const sources = this.contextSources(thread, run);
      const reads = readExtras(run)?.reads;
      const matter: ReadingMatter = {
        notes: notesOf(sources),
        files: run ? this.filesFor(run, sources.runs) : { shown: [], leftOut: [] },
        turns: buildCarryoverTurns({
          ...sources,
          coversUntilRunId: sources.latestSummary?.coversUntilRunId,
          excludeRunId: runId,
        }),
        question: question.trim() ? fenceQuestion(question, nonce) : '',
        results: reads ? readResults(this.repo, reads, Infinity) : [],
        texts,
        whole,
        fence,
        before,
        after,
      };
      return fitIntoRoom(matter, room, around);
    };
  }

  /**
   * Rebuilds a Council run's rounds from its stored messages, newest attempt per card. With `before`
   * only the rounds that came before that one.
   */
  private loadCouncilHistory(runId: string, before = Infinity): {
    answers: PeerDraftInput[];
    critiques: CouncilCritique[];
    synthesis: { content: string; roundIndex: number } | null;
  } {
    const rounds = new Map(this.repo.listRounds(runId).map((r) => [r.id, r]));
    const answers = new Map<ProviderId, PeerDraftInput>();
    const critiques = new Map<string, CouncilCritique>();
    const critiqueAttempts = new Map<string, number>();
    let synthesis: { content: string; roundIndex: number } | null = null;

    for (const m of this.repo.listMessagesByRun(runId)) {
      if (m.role !== 'assistant' || !m.agentId) continue;
      const round = m.roundId ? rounds.get(m.roundId) : undefined;
      if (round && round.roundIndex >= before) continue;
      const key = `${m.roundId}:${m.agentId}`;
      if (m.kind === 'critique') critiqueAttempts.set(key, (critiqueAttempts.get(key) ?? 0) + 1);
      if (m.status !== 'completed' || m.content.trim().length === 0) continue;

      if (m.kind === 'reply') {
        answers.set(m.agentId, {
          agentId: m.agentId,
          content: m.content,
          citations: m.citations,
        });
      } else if (m.kind === 'synthesis') {
        synthesis = { content: m.content, roundIndex: round?.roundIndex ?? 3 };
      } else if (m.kind === 'critique') {
        let verdict: CritiqueVerdict | null = null;
        let labelToAgent: Record<string, ProviderId> = {};
        try {
          const parsed = CritiqueVerdictSchema.safeParse(JSON.parse(m.parsedVerdictJson ?? 'null'));
          if (parsed.success) verdict = parsed.data;
          // A retried critique saw a new shuffle, so the round's stored labels do not fit it.
          if (critiqueAttempts.get(key) === 1) {
            const maps = JSON.parse(round?.labelMapJson ?? '{}') as Record<string, unknown>;
            labelToAgent = (maps[m.agentId] ?? {}) as Record<string, ProviderId>;
          }
        } catch {
          // Unreadable metadata: the critique's text still counts.
        }
        critiques.set(key, {
          agentId: m.agentId,
          content: m.content,
          verdict,
          citations: m.citations,
          roundIndex: round?.roundIndex ?? 2,
          labelToAgent,
        });
      }
    }

    return {
      answers: [...answers.values()],
      critiques: [...critiques.values()].sort((a, b) => a.roundIndex - b.roundIndex),
      synthesis,
    };
  }

  private copyParallelRepliesAsRound1(
    run: RunRecord,
    r1Drafts: readonly PeerDraftInput[],
    latestReplyByAgent: Map<ProviderId, MessageRecord>,
  ): void {
    const round = this.repo.createRound({
      runId: run.id,
      roundIndex: 1,
      roundKind: 'independent',
      status: 'completed',
    });
    this.repo.updateRoundStatus(round.id, 'completed');
    this.repo.updateRunStatus(run.id, 'running', { currentRound: 1 });
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.id,
      type: 'round.started',
      payload: { round: { ...round, status: 'completed' } },
    });

    for (const draft of r1Drafts) {
      const source = latestReplyByAgent.get(draft.agentId);
      const copied = this.repo.createMessage({
        threadId: run.threadId,
        runId: run.id,
        roundId: round.id,
        role: 'assistant',
        kind: 'reply',
        agentId: draft.agentId,
        transportMode: source?.transportMode ?? null,
        modelId: source?.modelId ?? null,
        content: draft.content,
        thinking: source?.thinking ?? '',
        status: 'completed',
      });
      const { citations = [], activity = [] } = source ?? {};
      this.repo.updateMessageSources(copied.id, { citations, activity });
      this.eventBus.publish({
        threadId: run.threadId,
        runId: run.id,
        type: 'message.done',
        payload: { message: { ...copied, citations, activity } },
      });
    }

    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.id,
      type: 'round.completed',
      payload: {
        roundId: round.id,
        roundIndex: 1,
        roundKind: 'independent',
        status: 'completed',
        succeededAgents: r1Drafts.map((d) => d.agentId),
        failedAgents: [],
      },
    });
  }

  /**
   * Rebuilds the prompt a message was written from. A step whose prompt cannot be rebuilt is
   * refused, because an answer to anything else would look like a retry and not be one.
   */
  private buildRetryTurn(
    existing: MessageRecord,
    run: RunRecord,
    thread: ThreadRecord,
    copy: RunCopy,
  ): RetryTurn {
    const triggerMsg = run.triggerMsgId ? this.repo.getMessage(run.triggerMsgId) : undefined;
    const triggerPrompt = triggerMsg?.content ?? '';
    const runMessages = this.repo.listMessagesByRun(run.id);
    const councilConfig = CouncilConfigSchema.parse(
      (run.configSnapshot.councilConfig as Partial<CouncilConfig> | undefined) ?? thread.councilConfig,
    );
    const round = this.repo.listRounds(run.id).find((r) => r.id === existing.roundId);
    const attachments = this.attachmentsOf(run);
    const notes: RunNotes = {
      runId: run.id,
      triggerPrompt,
      userSteers: this.loadRunSteers(run.id),
      copy,
    };

    if (TEAM_STEP_KINDS.has(existing.kind) || (run.mode === 'collaborate' && round?.roundKind === 'direct')) {
      return {
        ...this.buildTeamRetryTurn(existing, run, thread, notes, round),
        ...(round ? { round } : {}),
        attachments,
      };
    }

    if (existing.kind === 'critique' && existing.agentId) {
      const latest = new Map<ProviderId, PeerDraftInput>();
      for (const m of runMessages) {
        if (m.role === 'assistant' && m.kind === 'reply' && m.status === 'completed' && m.agentId) {
          const { agentId, content, citations } = m;
          latest.set(agentId, { agentId, content, citations });
        }
      }
      const drafts = [...latest.values()];
      const selfDraft: PeerDraftInput = drafts.find((d) => d.agentId === existing.agentId) ?? {
        agentId: existing.agentId,
        content: '',
      };
      const shuffled = shufflePeersForReviewer(existing.agentId, drafts.length > 0 ? drafts : [selfDraft]);
      const critiqueNonce = generateNonce();
      const { peers } = shuffled;
      return {
        systemPrompt: this.withSteerRule(
          notes,
          buildCouncilRound2SystemPrompt({
            lens: councilConfig.lens,
            nonce: critiqueNonce,
            anonymizePeers: councilConfig.anonymizePeers,
            agentId: existing.agentId,
          }),
          critiqueNonce,
        ),
        ...this.buildSharedPrompt(notes, thread, critiqueNonce, {
          readers: [existing.agentId],
          texts: [selfDraft, ...peers].map((d) => withSources(d.content, d.citations)),
          fence: ([own = '', ...others]) => [
            fenceWithNonce('your_round1_draft', critiqueNonce, own),
            ...others.map((text, i) => {
              const peer = peers[i]!;
              return fencePeerOutput(
                councilConfig.anonymizePeers ? peer.label : promptName(peer.agentId),
                critiqueNonce,
                text,
              );
            }),
          ],
        }),
        sources: uniteCitations(...drafts.map((d) => d.citations)),
        verdictSchema: CritiqueVerdictSchema,
        transformVerdict: (verdict) =>
          deanonymizeCritiqueVerdict(
            verdict as CritiqueVerdict,
            shuffled.labelToAgent,
            shuffled.reviewerId,
          ),
      };
    }

    if (existing.kind === 'synthesis' && existing.agentId) {
      const history = this.loadCouncilHistory(run.id, round?.roundIndex);
      const { answers, critiques } = history;
      const previousSynthesis = challengedSynthesis(history);
      const participants = dedupeProviders([...answers, ...critiques].map((d) => d.agentId));
      const synthesisNonce = generateNonce();
      const blocks = [
        ...answers.map((d) => ({
          id: `${promptName(d.agentId)}_round1`,
          labels: '',
          text: withSources(d.content, d.citations),
        })),
        ...critiques.map((c) => ({
          id: `${promptName(c.agentId)}_round${c.roundIndex}`,
          labels: this.critiqueLabels(councilConfig, c, promptName),
          text: withSources(c.content, c.citations),
        })),
      ];
      const material = this.materialFor(notes, answers, critiques, previousSynthesis);
      const talliedRound = Math.max(2, ...critiques.map((c) => c.roundIndex));
      const tally = buildCritiqueTally(
        critiques.filter((c) => c.roundIndex === talliedRound),
        participants,
      );
      return {
        systemPrompt: this.withSteerRule(
          notes,
          buildCouncilSynthesisSystemPrompt({
            lens: councilConfig.lens,
            nonce: synthesisNonce,
            participants,
            hasPreviousSynthesis: previousSynthesis !== null,
            anonymizePeers: councilConfig.anonymizePeers,
          }),
          synthesisNonce,
        ),
        ...this.buildSharedPrompt(notes, thread, synthesisNonce, {
          readers: [existing.agentId],
          ...this.finalAnswerTexts(material, blocks, synthesisNonce),
          after: [formatTallyBlock(tally, talliedRound, synthesisNonce), buildCouncilSynthesisStart()],
        }),
        sources: uniteCitations(...[...answers, ...critiques].map((d) => d.citations)),
        adoptSources: true,
        attachments,
        verdictSchema: SynthesisVerdictSchema,
        transformVerdict: (verdict) => withDecisionId(verdict as SynthesisVerdict),
        completeAnswer: (text) => withFinishedWork(text, material),
        ...(round ? { round } : {}),
        finished: async (outcome) => {
          if (!outcome.ok || !endedEarly(run.status)) return;
          const status = run.status === 'failed' ? 'completed_degraded' : 'completed';
          await this.finishRetriedRun(run, round, outcome, status, copy);
        },
      };
    }

    if (existing.kind === 'relay_step' && existing.agentId) {
      const { steps, indexOf, completedSteps } = this.loadRelaySteps(run);
      const index = indexOf(existing);
      if (index < 0) throw this.retryRefused('This step is not part of the relay any more.');
      return {
        ...this.buildRelayTurn(
          notes,
          thread,
          {
            steps,
            index,
            completedSteps: completedSteps.filter((s) => s.stepIndex <= index),
            skippedSteps: steps
              .slice(0, index)
              .map((s, i) => ({ stepIndex: i + 1, role: s.role, agentId: s.agentId }))
              .filter((s) => !completedSteps.some((done) => done.stepIndex === s.stepIndex)),
          },
        ),
        adoptSources: index === steps.length - 1,
        ...(index === 0 ? { attachments } : {}),
      };
    }

    if (run.mode === 'council' && existing.kind === 'reply' && existing.agentId) {
      const { lens } = councilConfig;
      const { systemPrompt, prompt, fit } = this.buildDirectTurn(run, thread, [existing.agentId], (agentId) =>
        buildCouncilRound1SystemPrompt({ lens, agentId, quality: run.quality }),
      );
      return { systemPrompt: systemPrompt(existing.agentId), prompt, fit, sources: [], attachments };
    }

    const { systemPrompt, prompt, fit } = this.buildDirectTurn(run, thread, [existing.agentId!]);
    return {
      systemPrompt: systemPrompt(existing.agentId!),
      prompt,
      fit,
      sources: [],
      attachments,
      // One of several answers only reads, and so does an agent that was asked later.
      mayChange: run.selectedAgents.length === 1 && run.selectedAgents[0] === existing.agentId,
    };
  }

  /** A relay's steps with the newest text of each one that was finished. */
  private loadRelaySteps(run: RunRecord): {
    steps: RelayStepConfig[];
    indexOf: (message: MessageRecord) => number;
    completedSteps: FinishedRelayStep[];
  } {
    const steps = Array.isArray(run.configSnapshot.relayConfig)
      ? (run.configSnapshot.relayConfig as RelayStepConfig[])
      : defaultRelayStepsForAgents(run.selectedAgents);
    const messages = this.repo.listMessagesByRun(run.id).filter((m) => m.kind === 'relay_step');
    const stepOfRound = this.stepsOfRounds(run, steps, messages);
    const indexOf = (m: MessageRecord) => stepOfRound.get(m.roundId ?? '') ?? -1;
    const finished = new Map<number, FinishedRelayStep>();
    for (const m of messages) {
      const step = m.status === 'completed' && steps[indexOf(m)];
      if (!step) continue;
      const stepIndex = indexOf(m) + 1;
      const { agentId, role } = step;
      finished.set(stepIndex, { stepIndex, agentId, role, content: m.content, citations: m.citations });
    }
    return {
      steps,
      indexOf,
      completedSteps: [...finished.values()].sort((a, b) => a.stepIndex - b.stepIndex),
    };
  }

  /**
   * Which step each round of a relay worked on, counted from 0. The events say it, but they are only
   * kept for some days. After that the order decides, because two steps can have the same agent and
   * the same name.
   */
  private stepsOfRounds(
    run: RunRecord,
    steps: readonly RelayStepConfig[],
    messages: readonly MessageRecord[],
  ): Map<string, number> {
    const known = new Map<string, number>();
    for (const { type, payload } of this.repo.listEventsForRun(run.id)) {
      const roundId = (payload.round as RunRoundRecord | undefined)?.id;
      if (type === 'round.started' && roundId && typeof payload.stepIndex === 'number') {
        known.set(roundId, payload.stepIndex - 1);
      }
    }
    let done = -1;
    for (const { id, status } of this.repo.listRounds(run.id)) {
      const message = messages.find((m) => m.roundId === id);
      const index =
        known.get(id) ??
        steps.findIndex((s, i) => i > done && s.agentId === message?.agentId && s.role === message.stepRoleLabel);
      known.set(id, index);
      if (status === 'completed') done = index;
    }
    return known;
  }

  private retryRefused(message: string): AppError {
    return new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 409 });
  }

  /** The pictures of the message that a run answers. Text files are part of every prompt instead. */
  private attachmentsOf(run: RunRecord): AttachmentRecord[] | undefined {
    return picturesAmong(run.triggerMsgId ? this.repo.listAttachmentsByMessage(run.triggerMsgId) : []);
  }

  // --- Retrying one step of a finished team run ------------------------------------

  /** Rebuilds a team step from the stored plan, sections, reviews and notes of its run. */
  private buildTeamRetryTurn(
    existing: MessageRecord,
    run: RunRecord,
    thread: ThreadRecord,
    notes: RunNotes,
    round: RunRoundRecord | undefined,
  ): RetryTurn {
    const agentId = existing.agentId!;
    const ref: RunRef = { runId: run.id, threadId: run.threadId };

    if (existing.kind === 'reply') {
      return {
        ...this.buildSoloTurn(notes, thread, agentId, run.quality),
        mayChange: true,
        finished: async (outcome) => {
          if (!outcome.ok) return;
          const status = run.status === 'completed_degraded' ? run.status : 'completed';
          await this.finishRetriedRun(run, round, outcome, status, notes.copy);
        },
      };
    }
    if (existing.kind === 'team_plan') {
      throw this.retryRefused(
        'The team already worked from this plan, so it cannot be made again on its own. Send your message again to start over.',
      );
    }

    const team = this.loadTeamHistory(run);
    if (existing.kind === 'subtask' || existing.kind === 'team_revision') {
      const item = team.itemOf.get(existing.id);
      const draft = item && team.drafts.get(item.id);
      if (!item || (existing.kind === 'team_revision' && !draft)) {
        throw this.retryRefused(
          'This part cannot be written again, because the plan it belongs to was not saved. Send your message again to start over.',
        );
      }
      const inputs: SubtaskInputs = { inputs: [], missingInputs: team.unavailable(item.subtaskId) };
      const unfinished = team.unfinishedBefore(existing);
      if (unfinished) inputs.unfinished = unfinished;
      if (!isBuiltIn(agentId) && existing.errorCode === ERROR_CODES.MODEL_NO_ANSWER) inputs.withoutNotes = true;
      const planned = team.plan.subtasks.find((st) => st.id === item.subtaskId);
      for (const other of team.items) {
        if (!planned?.dependsOn.includes(other.subtaskId)) continue;
        const section = team.sections.get(other.id);
        if (section) inputs.inputs.push(section);
        else inputs.missingInputs.push(describeMissingInput(other, 'it failed.'));
      }
      if (existing.kind === 'team_revision' && draft) {
        const drafts = team.items.flatMap((i) => team.drafts.get(i.id) ?? []);
        inputs.revision = { draft, sections: drafts, reviews: team.reviews, patches: team.patches };
      }
      return {
        ...this.buildSubtaskTurn(notes, thread, team, item, agentId, inputs),
        mayChange: this.mayWriteFiles(notes, team.items, item),
        part: planned ?? item,
        started: (message) => this.startSubtask(ref, item, message),
        finished: (outcome) => {
          const ok = outcome.ok && outcome.cleanText.trim().length > 0;
          this.finishSubtask(ref, item, outcome.message, ok);
          if (ok) this.suggestNewFinalAnswer(ref);
        },
      };
    }

    if (existing.kind === 'team_answer') {
      const drafts = team.items.flatMap((item) => team.drafts.get(item.id) ?? []);
      const questions = team.questions.filter((q) => q.to === agentId);
      if (questions.length === 0) throw this.retryRefused('These questions were not saved.');
      return {
        ...this.buildAnswerTurn(notes, thread, team, drafts, questions, agentId),
        finished: (outcome) => {
          if (this.recordAnswers(ref, questions, outcome).length > 0) this.suggestNewFinalAnswer(ref);
        },
      };
    }

    if (existing.kind === 'team_review') {
      const drafts = team.items.flatMap((item) => team.drafts.get(item.id) ?? []);
      if (drafts.length === 0) throw this.retryRefused('There is no finished part to review.');
      return {
        ...this.buildReviewTurn(notes, thread, team, drafts, agentId),
        finished: (outcome) => {
          const review = outcome.ok && parseTeamReviewSafe(outcome.message.parsedVerdictJson);
          if (review) notes.copy.recordReview(agentId, outcome.whole ?? [], review);
          if (outcome.ok) this.suggestNewFinalAnswer(ref);
        },
      };
    }

    const sections = team.items.flatMap((item) => team.sections.get(item.id) ?? []);
    if (sections.length === 0) {
      throw this.retryRefused('None of the parts were finished, so there is nothing to put together.');
    }
    const inputs: MergeInputs = {
      ...team,
      sections,
      openPatches: team.patches.filter((p) => !p.itemId || !team.sections.get(p.itemId)?.revised),
    };
    return {
      ...this.buildMergeTurn(notes, thread, inputs, agentId, !isBuiltIn(agentId) && existing.errorCode === ERROR_CODES.MODEL_NO_ANSWER),
      adoptSources: true,
      verdictSchema: SynthesisVerdictSchema,
      finished: async (first, retry) => {
        let outcome = first as AgentStreamOutcome<SynthesisVerdict>;
        const canStandIn = retry.standIns && !outcome.aborted && round;
        if (!outcome.ok && canStandIn && outcome.errorCode !== ERROR_CODES.BUDGET_EXCEEDED) {
          const writers = await this.usableAgents(fourFirst(team.participants.filter((p) => p !== agentId)));
          if (writers.length > 0 && !retry.signal.aborted) {
            outcome = await this.writeFinalAnswer({
              run: { ...notes, ...ref, quality: run.quality },
              thread,
              inputs,
              round,
              lead: agentId,
              writers,
              attachments: this.attachmentsOf(run),
              retriedFromMessageId: existing.id,
              ...retry,
            });
          }
        }
        if (!outcome.ok) return;
        const wasWhole =
          run.status === 'completed' ||
          this.repo
            .listEventsForRun(run.id)
            .some(
              (ev) =>
                ev.type === 'round.started' &&
                ev.payload.degraded === false &&
                (ev.payload.round as RunRoundRecord | undefined)?.id === round?.id,
            );
        const status = wasWhole && outcome.agentId === agentId ? 'completed' : 'completed_degraded';
        await this.finishRetriedRun(run, round, outcome, status, notes.copy);
      },
    };
  }

  /** Reads a team run's work back from its stored messages, the newest version of everything. */
  private loadTeamHistory(run: RunRecord): TeamHistory {
    let plan: TeamPlan;
    try {
      plan = TeamPlanSchema.parse(JSON.parse(run.planJson ?? 'null'));
    } catch {
      throw this.retryRefused(
        'The plan of this run was not saved, so its steps cannot be repeated. Send your message again to start over.',
      );
    }
    const all = this.repo.listWorkItemsByRun(run.id);
    const items = all.filter((item) => item.status !== 'skipped');
    const byId = new Map(items.map((item) => [item.id, item]));
    const itemOf = new Map<string, WorkItemRecord>();
    const link = (messageId: unknown, workItemId: unknown) => {
      const item = byId.get(String(workItemId));
      if (item && typeof messageId === 'string') itemOf.set(messageId, item);
    };
    let participants = run.selectedAgents;
    const takenAway = new Set<unknown>();
    for (const { type, payload } of this.repo.listEventsForRun(run.id)) {
      if (type === 'team.plan' && Array.isArray(payload.participants)) {
        participants = payload.participants as ProviderId[];
      }
      if (type === 'team.subtask.reassigned' && payload.by === 'user') {
        takenAway.add(payload.stoppedMessageId);
        participants = dedupeProviders([...participants, payload.to as ProviderId]);
      }
      if (type === 'team.subtask.started' || type === 'team.subtask.done') {
        link(payload.messageId, payload.workItemId);
      }
    }
    for (const item of items) link(item.messageId, item.id);
    const messages = this.repo.listMessagesByRun(run.id);
    // Events are only kept for some days. After that a message's role says which part it was.
    for (const m of messages) {
      if (itemOf.has(m.id) || (m.kind !== 'subtask' && m.kind !== 'team_revision')) continue;
      const [item, another] = items.filter((i) => i.role === m.stepRoleLabel);
      if (item && !another) itemOf.set(m.id, item);
    }

    const drafts = new Map<string, TeamSection>();
    const sections = new Map<string, TeamSection>();
    const reviews = new Map<ProviderId, TeamReviewEntry>();
    for (const m of messages) {
      if (!m.agentId || !TEAM_STEP_KINDS.has(m.kind)) continue;
      if (m.status !== 'completed') continue;
      const { agentId, citations, activity } = m;
      const item = itemOf.get(m.id);
      const text = m.content.trim() ? m.content : null;
      if (m.kind === 'subtask' && item && text) {
        const section: TeamSection = {
          item: { ...item, owner: agentId },
          text,
          citations,
          activity,
          notes: parseTeamNotes(m.parsedVerdictJson),
        };
        drafts.set(item.id, section);
        sections.set(item.id, section);
      } else if (m.kind === 'team_revision' && item && text) {
        sections.set(item.id, {
          item: { ...item, owner: agentId },
          text,
          revised: true,
          citations: uniteCitations(sections.get(item.id)?.citations, citations),
          activity: keepMisfits(sections.get(item.id)?.activity, activity),
          notes: sections.get(item.id)?.notes ?? null,
        });
      } else if (m.kind === 'team_review') {
        const review = parseTeamReviewSafe(m.parsedVerdictJson);
        if (review || text) reviews.set(agentId, { agentId, review, prose: m.content, citations });
      }
    }
    const removed = all.filter((item) => item.status === 'skipped');
    const written = parseTeamPlanSafe(
      messages.find((m) => m.kind === 'team_plan' && m.status === 'completed')?.parsedVerdictJson,
    );
    const reviewed = items.flatMap((item) => (drafts.get(item.id) ?? sections.get(item.id))?.item ?? []);
    return {
      plan,
      items,
      leftOut: removed.map((item) => item.title),
      questions: this.repo.listTeamQuestions(run.threadId).filter((q) => q.runId === run.id),
      unavailable: (subtaskId) =>
        written
          ? unavailableInputs(
              { ...written, subtasks: foldExtraParts(written.subtasks, maxTeamParts(participants.length)) },
              removed.map((item) => item.subtaskId),
              subtaskId,
            )
          : [],
      participants,
      itemOf,
      unfinishedBefore: (message) => {
        const earlier = messages.slice(0, messages.findIndex((m) => m.id === message.id));
        const draft = earlier.findLast(
          (m) =>
            takenAway.has(m.id) &&
            m.kind === message.kind &&
            itemOf.get(m.id)?.id === itemOf.get(message.id)?.id &&
            m.content.trim().length > 0,
        );
        return draft?.agentId
          ? { author: draft.agentId, text: draft.content, citations: draft.citations }
          : undefined;
      },
      drafts,
      sections,
      reviews: [...reviews.values()],
      patches: attributePatches([...reviews.values()], reviewed),
    };
  }

  /** A part that changed after the final answer was written is not in it yet. */
  private suggestNewFinalAnswer(run: RunRef): void {
    const hasAnswer = this.repo
      .listMessagesByRun(run.runId)
      .some((m) => m.kind === 'team_converge');
    if (!hasAnswer) return;
    this.eventBus.publish({
      threadId: run.threadId,
      runId: run.runId,
      type: 'run.notice',
      payload: { message: 'The final answer does not include this new version yet. Retry it to update it.' },
    });
  }

  /** Ends a run again, now with the answer that a retry brought. */
  private async finishRetriedRun(
    run: RunRecord,
    round: RunRoundRecord | undefined,
    outcome: AgentStreamOutcome,
    status: 'completed' | 'completed_degraded',
    copy: RunCopy,
  ): Promise<void> {
    if (copy.isOpen) await copy.end();
    const ref: RunRef = { runId: run.id, threadId: run.threadId };
    if (round) {
      const { id: roundId, roundIndex, roundKind } = round;
      this.repo.updateRoundStatus(roundId, 'completed');
      this.eventBus.publish({
        ...ref,
        type: 'round.completed',
        payload: { roundId, roundIndex, roundKind, status: 'completed' },
      });
    }
    const verdict = outcome.parsedVerdict as SynthesisVerdict | null;
    if (run.mode === 'collaborate') this.recordFinalAnswer(ref, { ...outcome, parsedVerdict: verdict });
    this.repo.updateRunStatus(run.id, status, { errorCode: null, errorMessage: null });
    const facts = {
      status,
      durationMs: outcome.message.latencyMs ?? 0,
      ...(verdict?.consensus ? { consensus: verdict.consensus } : {}),
      hasPendingDecision: Boolean(verdict?.decision_card && !verdict.decision_card.resolvedOptionId),
    };
    this.publishRunSettled(run.id, facts);
    await this.hooks.emitOnRunComplete({
      ...ref,
      ...facts,
      mode: run.mode,
      selectedAgents: run.selectedAgents,
      errorCode: null,
      timestamp: Date.now(),
    });
  }

  /** A retry in an older run sees the conversation as it was then. */
  private runsUpTo(run: RunRecord): RunRecord[] {
    return this.repo.listRuns(run.threadId, 100).filter((r) => r.startedAt <= run.startedAt);
  }

  private buildContextForThread(
    thread: ThreadRecord,
    currentPrompt: string,
    currentRunId: string,
    volatileBlocks: readonly string[] = [],
    nonce?: string,
    budgetTokens?: number,
  ): RunContext {
    const run = this.repo.getRun(currentRunId);
    const budget = budgetTokens ?? this.contextBudgetOf(run, thread.id);
    const assemble = (blocks: readonly string[]) =>
      this.assembleContext(thread, currentPrompt, currentRunId, [...blocks, ...volatileBlocks], nonce, budget);
    const fit = this.fitFor(thread, currentPrompt, currentRunId, nonce, { before: volatileBlocks });

    const reads = readExtras(run)?.reads;
    if (!reads || reads.results.length + (reads.more?.length ?? 0) === 0) {
      return { ...assemble([]), shortened: [], fit };
    }
    const { staticTokens, volatileTokens } = assemble([]);
    const results = readResults(this.repo, reads, (budget - staticTokens - volatileTokens) * 4);
    const shortened = results.filter((result) => result.shortened).map((result) => result.title);
    return { ...assemble(fenceResults(results)), shortened, fit };
  }

  /** What one agent is told now of all that is remembered. `room`: the tokens that it can take in, when it is a linked AI. */
  private standingFor(threadId: string, agent: ProviderId, kind: MessageKind, room: number | null): StandingBlock {
    const thread = this.repo.getThread(threadId);
    return thread ? this.memory.blockFor({ thread, agent, kind, ...(room === null ? {} : { room }) }) : NOTHING_STANDING;
  }

  /** What stands in a new run in which something may be suggested. Nothing at all in every other one. */
  private rememberFacts(
    threadId: string,
    asked: Omit<Parameters<typeof isWorthALook>[0], 'thread'>,
    agents: readonly ProviderId[],
    quality: QualityTier,
  ): { remember?: RunRemember } {
    const thread = this.repo.getThread(threadId);
    if (!thread || !isWorthALook({ ...asked, thread }) || !this.memory.maySuggest()) return {};
    const remember = whoPoints(agents, (agent) => this.adapters.roomOf(agent, quality));
    return remember ? { remember } : {};
  }

  /** What one turn is told now of the memory, and whether it may suggest something. Not when it is asked again or as well. */
  private toldOfMemory(
    { handle, runId, threadId, agentId, message }: RunRef & { handle?: ActiveRunHandle; agentId: ProviderId; message: MessageRecord },
    room: number | null,
  ): { standing: string; leftOut: number; mayPoint: boolean } {
    const { text, leftOut } = this.standingFor(threadId, agentId, message.kind, room);
    const isAsked = handle && message.kind === 'reply' && readRemember(this.repo.getRun(runId))?.agent === agentId;
    const thread = isAsked ? this.repo.getThread(threadId) : undefined;
    return { standing: text, leftOut, mayPoint: Boolean(thread && knownGoesAlong(thread).owner && this.memory.maySuggest()) };
  }

  /** Never touches the answer, which is saved already. */
  private suggestToRemember({ runId, threadId }: RunRef, answer: string): void {
    try {
      const { words } = extractRemember(answer, this.questionOf(runId));
      if (words && this.memory.suggest({ runId, words })) this.eventBus.publish({ threadId, type: 'memory.updated', payload: {} });
    } catch (err) {
      this.logger.warn('A suggestion to remember something was not kept', { runId, error: err instanceof Error ? err.name : 'Error' });
    }
  }

  /** The most bytes that the instructions of a run and what is remembered take in the system prompt of one of these agents. */
  private takenByInstructions(run: RunRecord | undefined, threadId: string, agents: readonly ProviderId[]): number {
    const quality = run?.quality ?? 'fast';
    return instructionBytes(
      readExtras(run),
      agents,
      (agent) => this.standingFor(threadId, agent, 'reply', this.adapters.roomOf(agent, quality)).text,
    );
  }

  /** What the instructions of a run and what is remembered take comes off the room for everything else. */
  private contextBudgetOf(run: RunRecord | undefined, threadId: string): number {
    const taken = this.takenByInstructions(run, threadId, whoShares(run?.selectedAgents ?? []));
    return Math.max(0, this.config.contextBudgetTokens - Math.ceil(taken / 4));
  }

  private assembleContext(
    thread: ThreadRecord,
    currentPrompt: string,
    currentRunId: string,
    volatileBlocks: readonly string[],
    nonce: string | undefined,
    budgetTokens: number,
  ): AssembledContext {
    const current = this.repo.getRun(currentRunId);
    const sources = this.contextSources(thread, current);

    return assembleThreadContext({
      ...sources,
      currentPrompt,
      currentRunId,
      // Where there is a workspace they lie in it. Whoever answers without one gets them when it is asked.
      ...(current && !accessOf(current)?.machine ? { fileBlocks: fenceFiles(this.filesFor(current, sources.runs)) } : {}),
      volatileBlocks,
      budgetTokens,
      ...(nonce ? { nonce } : {}),
    });
  }

  private contextSources(thread: ThreadRecord, run: RunRecord | undefined) {
    return { ...whatIsKnown(this.repo, thread), ...this.conversationFor(thread, run) };
  }

  /** What a run may know of the conversation. */
  private conversationFor(thread: ThreadRecord, run: RunRecord | undefined) {
    const latestSummary = this.repo.getLatestThreadSummary(thread.id) ?? null;
    const runs = run ? this.runsUpTo(run) : this.repo.listRuns(thread.id, 100);
    // Answers that are worked out come as drafts of this run already, and there without names.
    const promoted = run?.configSnapshot.promotedFromRunId ?? null;
    const messages = this.repo.listMessages(thread.id).filter((m) => !promoted || m.runId !== promoted);
    const reads = readExtras(run)?.reads;
    if (!run || !reads) return { runs, messages, latestSummary };
    if (!reads.conversation) return { runs: [], messages: [], latestSummary: null };

    // A question that was asked between two parts of a workflow stood there after its own question.
    const askedAt = Math.min(...runs.filter((r) => r.triggerMsgId === run.triggerMsgId).map((r) => r.startedAt));
    const summarised = latestSummary?.coversUntilRunId ? this.repo.getRun(latestSummary.coversUntilRunId) : undefined;
    return {
      runs: runs.filter((r) => r.startedAt < askedAt),
      messages: messages.filter((m) => m.createdAt < askedAt),
      latestSummary: summarised && summarised.startedAt >= askedAt ? null : latestSummary,
    };
  }

  private resolveInitialModerator(
    councilConfig: CouncilConfig,
    participants: readonly ProviderId[],
  ): ProviderId {
    if (councilConfig.moderator !== 'auto') {
      return councilConfig.moderator;
    }
    return pickLead(participants, this.repo, this.adapters);
  }

  private async runAfterRoundHook(
    handle: ActiveRunHandle,
    roundIndex: number,
    roundKind: RoundKind,
    outcomes: readonly AgentStreamOutcome<unknown>[],
  ): Promise<void> {
    const outputs: AgentMap<string> = {};
    const succeededProviders: ProviderId[] = [];
    const failedProviders: ProviderId[] = [];

    for (const o of outcomes) {
      if (o.ok) {
        succeededProviders.push(o.agentId);
        outputs[o.agentId] = o.cleanText;
      } else {
        failedProviders.push(o.agentId);
      }
    }

    await this.hooks.runAfterRound({
      runId: handle.runId,
      threadId: handle.threadId,
      roundIndex,
      roundKind,
      succeededProviders,
      failedProviders,
      outputs,
    });
  }

  private finalizeRun(
    handle: ActiveRunHandle,
    status: 'completed' | 'completed_degraded' | 'aborted' | 'failed',
    extra?: {
      errorCode?: string | null;
      errorMessage?: string | null;
      consensus?: 'unanimous' | 'majority' | 'split';
      hasPendingDecision?: boolean;
    },
  ): void {
    handle.settled = true;
    this.endOpenSteps(handle.runId);
    const run = this.repo.updateRunStatus(handle.runId, status, {
      ...(extra?.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
      ...(extra?.errorMessage !== undefined
        ? {
            errorMessage: extra.errorMessage
              ? sanitizePublicErrorDetail(extra.errorMessage)
              : extra.errorMessage,
          }
        : {}),
    });

    this.eventBus.publish({
      threadId: handle.threadId,
      runId: handle.runId,
      type: 'run.completed',
      payload: {
        runId: handle.runId,
        status,
        durationMs: Date.now() - handle.startedAt,
        ...(extra?.consensus ? { consensus: extra.consensus } : {}),
        ...(extra?.hasPendingDecision !== undefined
          ? { hasPendingDecision: extra.hasPendingDecision }
          : {}),
        ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra?.errorMessage ? { errorMessage: extra.errorMessage } : {}),
        // What the run stored on its way has to be on an open page as well.
        ...(run ? { run } : {}),
      },
    });

    handle.tracer.emit('run.complete', {
      status: status === 'failed' || status === 'aborted' ? 'error' : 'ok',
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      attributes: {
        finalStatus: status,
        durationMs: Date.now() - handle.startedAt,
        runCostUsd: handle.runCostUsd,
      },
    });
  }

  private whoRests(failedAgent: ProviderId): { failedAgent: ProviderId; untilMs?: number } {
    const untilMs = this.adapters.peekCircuit?.(failedAgent).untilMs;
    return { failedAgent, ...(untilMs ? { untilMs } : {}) };
  }

  private async finalizeRunAndPostProcess(
    handle: ActiveRunHandle,
    status: 'completed' | 'completed_degraded' | 'aborted' | 'failed',
    extra?: {
      errorCode?: string | null;
      errorMessage?: string | null;
      assistantSample?: string;
      consensus?: 'unanimous' | 'majority' | 'split';
      hasPendingDecision?: boolean;
    },
  ): Promise<void> {
    if (handle.copy.isOpen) await handle.copy.end();
    await this.endMachineOf(handle);
    this.finalizeRun(handle, status, extra);

    await this.hooks.emitOnRunComplete({
      runId: handle.runId,
      threadId: handle.threadId,
      mode: handle.mode,
      status,
      selectedAgents: handle.selectedAgents,
      durationMs: Date.now() - handle.startedAt,
      ...(extra?.hasPendingDecision !== undefined
        ? { hasPendingDecision: extra.hasPendingDecision }
        : {}),
      ...(extra?.consensus ? { consensus: extra.consensus } : {}),
      errorCode: extra?.errorCode ?? null,
      ...(status === 'failed' && handle.selectedAgents.length === 1 ? this.whoRests(handle.selectedAgents[0]!) : {}),
      timestamp: Date.now(),
    });

    if (
      !this.shuttingDown &&
      (status === 'completed' || status === 'completed_degraded')
    ) {
      this.maybeTriggerAutoTitle(handle, extra?.assistantSample ?? '');
      if (handle.needsCompaction) {
        this.maybeTriggerCompaction(handle);
      }
    }
  }

  private maybeTriggerAutoTitle(handle: ActiveRunHandle, assistantSample: string): void {
    const thread = this.repo.getThread(handle.threadId);
    if (!thread || !this.titles.wantsBetterTitle(thread)) return;

    const controller = new AbortController();
    this.backgroundControllers.add(controller);

    const task = (async () => {
      try {
        let title: string | null = null;
        const provider = handle.selectedAgents.find(isBuiltIn);
        const isUsable = provider !== undefined && (await this.adapters.isUsable(provider)).ok;

        if (isUsable && !controller.signal.aborted) {
          try {
            const generated = await this.collectFinishedText(handle, {
              runId: handle.runId,
              threadId: handle.threadId,
              provider,
              systemPrompt: buildAutoTitleSystemPrompt(),
              prompt: buildAutoTitleUserPrompt(handle.triggerPrompt, assistantSample),
              quality: 'fast',
              maxOutputTokens: 40,
              wallTimeoutMs: 10_000,
              stallTimeoutMs: 8_000,
              signal: controller.signal,
            });
            title = generated && readGeneratedTitle(generated);
          } catch {
            // The words of the question stay the title.
          }
        }

        if (this.shuttingDown || this.repo.db.isClosed) return;
        this.titles.improve(handle.threadId, title, handle.triggerPrompt, handle.runId);
      } catch (err) {
        this.logger.warn('Auto-title background task failed', {
          threadId: handle.threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.backgroundControllers.delete(controller);
      }
    })();

    this.trackBackgroundTask(task, { threadId: handle.threadId, controller });
  }

  private maybeTriggerCompaction(handle: ActiveRunHandle): void {
    const controller = new AbortController();
    this.backgroundControllers.add(controller);

    const task = (async () => {
      try {
        if (this.shuttingDown || this.repo.db.isClosed) return;

        const thread = this.repo.getThread(handle.threadId);
        if (!thread) return;
        const latestSummary = this.repo.getLatestThreadSummary(handle.threadId);
        const unsummarizedTurns = buildCarryoverTurns({
          runs: this.repo.listRuns(handle.threadId, 200),
          messages: this.repo.listMessages(handle.threadId),
          coversUntilRunId: latestSummary?.coversUntilRunId ?? null,
        });
        const { staticTokens } = this.buildContextForThread(thread, '', handle.runId);
        const toCompact = selectTurnsForCompaction(
          unsummarizedTurns,
          this.config.contextBudgetTokens - staticTokens,
        );
        const coversUntilRunId = toCompact.at(-1)?.runId;
        if (!coversUntilRunId) return;

        const transcript = truncateHeadTail(
          toCompact.map((t) => t.text).join(TURN_SEPARATOR),
          COMPACTION_INPUT_MAX_CHARS * COMPACTION_MAX_PARTS,
        );
        // Linked AIs write no summaries. Long conversations are shortened for them each time.
        const provider = handle.selectedAgents.find(isBuiltIn);
        if (!provider) return;
        const usable = await this.adapters.isUsable(provider);
        if (!usable.ok || controller.signal.aborted) return;

        let summaryText = latestSummary?.summaryText ?? '';
        for (let from = 0; from < transcript.length; from += COMPACTION_INPUT_MAX_CHARS) {
          const part = transcript.slice(from, from + COMPACTION_INPUT_MAX_CHARS);
          const updated = await this.collectFinishedText(handle, {
            runId: handle.runId,
            threadId: handle.threadId,
            provider,
            systemPrompt: buildSummarySystemPrompt(),
            prompt: buildSummaryUserPrompt(part, summaryText),
            quality: 'fast',
            maxOutputTokens: 1500,
            wallTimeoutMs: 60_000,
            stallTimeoutMs: 30_000,
            signal: controller.signal,
          });
          if (!updated) {
            if (!controller.signal.aborted) {
              this.logger.warn('Rolling summary was incomplete and was not saved', {
                threadId: handle.threadId,
                provider,
              });
            }
            return;
          }
          summaryText = updated;
        }
        if (this.shuttingDown || this.repo.db.isClosed) return;

        this.repo.createThreadSummary({
          threadId: handle.threadId,
          coversUntilRunId,
          summaryText,
          tokenEstimate: estimateTokens(summaryText),
        });
      } catch (err) {
        this.logger.warn('Rolling compaction background task failed', {
          threadId: handle.threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.backgroundControllers.delete(controller);
      }
    })();

    this.trackBackgroundTask(task, { threadId: handle.threadId, controller });
  }

  /**
   * Runs a background turn and returns its trimmed text, or null unless the provider
   * finished it: an error, an abort, an API output limit, or a stream that just ends all
   * leave text that must not be stored as if it were complete.
   */
  private async collectFinishedText(
    { noAutoApi, routeDecision }: ActiveRunHandle,
    request: AdapterTurnRequest,
  ): Promise<string | null> {
    const bill = new TurnBill(request.provider);
    let text = '';
    let finished = false;
    let failed = false;
    let overApi = false;
    let outputTokens = 0;
    const neverPaid = Boolean(routeDecision?.insteadOf || readExtras(this.repo.getRun(request.runId))?.neverPaid);
    for await (const told of this.adapters.streamTurn({ request, neverPaid, noAutoApi })) {
      const ev = withoutZero(told);
      bill.add(ev);
      if (ev.type === 'init') {
        overApi = ev.transport === 'api';
      } else if (ev.type === 'text_delta') {
        text += ev.text;
      } else if (ev.type === 'usage') {
        outputTokens = ev.usage.outputTokens ?? outputTokens;
      } else if (ev.type === 'error') {
        failed = true;
      } else if (ev.type === 'done') {
        finished = true;
        if (ev.fullText) text = ev.fullText;
        outputTokens = ev.usage?.outputTokens ?? outputTokens;
      }
    }
    if (bill.paidUsd && !this.repo.db.isClosed) this.repo.addSpend(bill.paidUsd);
    // CLI transports do not enforce `maxOutputTokens`, so only an API reply can hit it.
    const hitLimit = overApi && outputTokens >= (request.maxOutputTokens ?? Infinity);
    if (!finished || failed || hitLimit || request.signal.aborted) return null;
    return text.trim() || null;
  }

  /** Only the first step of a relay gets the pictures; the others get what was written before them. */
  private assertStarterSeesPictures(starter: RelayStepConfig | undefined, neverPaid = false): void {
    const id = starter?.agentId;
    if (!id || this.adapters.getCapabilities(id).supportsImages) return;
    if (!neverPaid && this.adapters.hasApiFallback(id)) return;
    throw new AppError({
      code: ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: `${agentName(id)} starts but cannot look at pictures. Let another agent start.`,
      status: 422,
      provider: id,
      retryable: false,
    });
  }

  /** The same for a run that is there already. One that must not cost money cannot be given to a paid API. */
  private assertBudgetFor(run: RunRecord, agents: readonly ProviderId[], forced = false): void {
    if (forced || !readExtras(run)?.neverPaid) {
      return this.assertDailyBudget(agents, this.attachmentsOf(run) !== undefined && !accessOf(run)?.machine, forced);
    }
    if (agents.some((id) => !this.adapters.costsMoney(id))) return;
    throw new AppError({
      code: ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: agents.map((agent) => `${describeNotReady({ agent, why: whyNoCompany(this.adapters.linkedOf(agent)) })}.`).join(' '),
      status: 422,
      retryable: false,
    });
  }

  /** Paid API use only: the daily limit never stops work that stays on subscriptions. */
  private assertDailyBudget(agents: readonly ProviderId[], hasImages: boolean, forced = false): void {
    const limit = this.config.maxDailyCostUsd;
    if (limit <= 0 || !agents.some((id) => this.mayUsePaidApi(id, hasImages, forced))) return;
    if (this.repo.getDailySpend().costUsd < limit) return;
    throw new AppError({
      code: ERROR_CODES.BUDGET_EXCEEDED,
      message: `Daily spend limit ($${limit.toFixed(2)}) for paid API use reached.`,
      status: 402,
      retryable: false,
      actionHint: getActionHint(ERROR_CODES.BUDGET_EXCEEDED),
    });
  }

  /** Whether a turn may cost money. Turns on a subscription never do, whatever price their CLI estimates. */
  private mayUsePaidApi(agentId: ProviderId, hasImages: boolean, forced = false): boolean {
    if (this.adapters.costsMoney(agentId)) return true;
    const sentToApi =
      forced ||
      this.config.autoApiFallback ||
      (hasImages && !this.adapters.getCapabilities(agentId).supportsImages);
    return sentToApi && this.adapters.hasApiFallback(agentId);
  }

  /** Runs in the background: a health check can start the CLI, and a reply must not wait for it. */
  private publishProviderHealth(target: {
    threadId: string;
    runId: string;
    agentId: ProviderId;
  }): void {
    const controller = new AbortController();
    this.backgroundControllers.add(controller);
    // The check itself cannot be cancelled, so stopping only ends the wait for it.
    const stopped = new Promise<null>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(null), { once: true });
    });

    const task = (async () => {
      try {
        const health = await Promise.race([this.adapters.getHealth(target.agentId), stopped]);
        if (!health || controller.signal.aborted) return;
        if (this.shuttingDown || this.repo.db.isClosed) return;
        const { linked } = health;
        if (!linked && !isBuiltIn(target.agentId)) return;
        this.eventBus.publish({
          threadId: target.threadId,
          runId: target.runId,
          type: 'provider.status',
          payload: linked ? ({ provider: linked.id, linked } satisfies LinkedStatus) : { provider: target.agentId, health },
        });
      } catch (err) {
        this.logger.warn('Provider status update failed', {
          provider: target.agentId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.backgroundControllers.delete(controller);
      }
    })();

    this.trackBackgroundTask(task, { threadId: target.threadId, controller });
  }

  private trackBackgroundTask(task: Promise<void>, work: BackgroundWork): void {
    this.backgroundTasks.set(task, work);
    void task
      .catch((err: unknown) => {
        const level = this.isThreadGone(work.threadId) ? 'debug' : 'error';
        this.logger[level]('Background task failed', {
          threadId: work.threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.backgroundTasks.delete(task);
      });
  }
}
