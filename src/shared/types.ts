import { z } from 'zod';
import type { AgentAccess, Citation, ToolActivity, TurnAccess } from './access.js';
import type { TurnGateway } from './connections.js';
import type { ThreadMachine } from './machines.js';
import type { AnswerStage, LinkedView } from './linked.js';
import type { ThreadTeam } from './saved-teams.js';
import type { UsageWindow } from './usage.js';

export const PROVIDER_IDS = ['antigravity', 'claude', 'grok', 'codex'] as const;
/** The agents that come with the app. What only their programs have is a table with these keys. */
export type BuiltInId = (typeof PROVIDER_IDS)[number];
/** An AI that the owner linked. The app makes the id, and it never comes back. */
export type LinkedId = `own:${string}`;
export type ProviderId = BuiltInId | LinkedId;

export const LinkedIdSchema = z.templateLiteral(['own:', z.string().regex(/^[a-z0-9]{10}$/)]);
export const ProviderIdSchema = z.union([z.enum(PROVIDER_IDS), LinkedIdSchema]);
export const isBuiltIn = (id: ProviderId): id is BuiltInId => (PROVIDER_IDS as readonly string[]).includes(id);
/** Not one of an agent that only a later version of the app has. */
export const isAgentId = (id: string | null): id is ProviderId => ProviderIdSchema.safeParse(id).success;

/** Something for each agent that has it. */
export type AgentMap<T> = { [id: string]: T | undefined };
/** What is there, with the agent it belongs to. */
export const entriesOf = <T>(map: AgentMap<T>): [ProviderId, T][] =>
  Object.entries(map).filter((entry): entry is [ProviderId, T] => entry[1] !== undefined);
export const valuesOf = <T>(map: AgentMap<T>): T[] => entriesOf(map).map(([, value]) => value);

/** Each of them once: the four in their usual order, then linked ones as they come. */
export function inOrder(ids: Iterable<ProviderId>): ProviderId[] {
  const all = new Set(ids);
  return [...PROVIDER_IDS.filter((id) => all.has(id)), ...[...all].filter((id) => !isBuiltIn(id))];
}

/** Most agents one run can use. */
export const MAX_AGENTS_PER_RUN = 4;

/** When a team shows its plan and waits for the owner before working. */
export const PLAN_CHECKS = ['never', 'deep', 'always'] as const;
export type PlanCheck = (typeof PLAN_CHECKS)[number];
export const PlanCheckSchema = z.enum(PLAN_CHECKS);

export const TRANSPORT_MODES = ['cli-oneshot', 'acp-stdio', 'api', 'linked', 'mock'] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const RUN_MODES = ['parallel', 'council', 'relay', 'collaborate'] as const;
export type RunMode = (typeof RUN_MODES)[number];
export const RunModeSchema = z.enum(RUN_MODES);

export const ROUTING_POLICIES = ['auto', 'manual'] as const;
export type RoutingPolicy = (typeof ROUTING_POLICIES)[number];
export const RoutingPolicySchema = z.enum(ROUTING_POLICIES);

export const TASK_CLASSES = [
  'coding',
  'reasoning',
  'research',
  'current_events',
  'creative',
  'multimodal',
  'chat',
  'other',
] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];
export const TaskClassSchema = z.enum(TASK_CLASSES);

export const ROUTE_OUTCOMES = ['single', 'team'] as const;
export type RouteOutcome = (typeof ROUTE_OUTCOMES)[number];

export const ROUTE_SOURCES = [
  'mention',
  'single_healthy',
  'heuristic',
  'llm',
  'heuristic_fallback',
  'manual',
] as const;
export type RouteSource = (typeof ROUTE_SOURCES)[number];
export const RouteSourceSchema = z.enum(ROUTE_SOURCES);

export const QUALITY_TIERS = ['fast', 'deep'] as const;
export type QualityTier = (typeof QUALITY_TIERS)[number];
export const QualityTierSchema = z.enum(QUALITY_TIERS);

export const COUNCIL_LENSES = ['balanced', 'red-team', 'architect-pragmatist', 'fact-check'] as const;
export type CouncilLens = (typeof COUNCIL_LENSES)[number];
export const CouncilLensSchema = z.enum(COUNCIL_LENSES);

export const RUN_STATUSES = [
  'queued',
  'running',
  'waiting_steer',
  'paused_on_error',
  'completed',
  'completed_degraded',
  'aborted',
  'interrupted',
  'failed',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const ROUND_KINDS = [
  'direct',
  'independent',
  'critique',
  'rebuttal',
  'synthesis',
  'relay_step',
  'team_plan',
  'subtask',
  'team_answer',
  'team_review',
  'team_revision',
  'team_converge',
] as const;
export type RoundKind = (typeof ROUND_KINDS)[number];

export const MESSAGE_STATUSES = [
  'streaming',
  'completed',
  'aborted',
  'interrupted',
  'error',
] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const MESSAGE_KINDS = [
  'prompt',
  'interjection',
  'reply',
  'critique',
  'synthesis',
  'relay_step',
  'subtask',
  'team_answer',
  'team_review',
  'team_revision',
  'team_converge',
  'team_plan',
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const RUN_PHASES = [
  'parallel',
  'r1',
  'r2',
  'synthesis',
  'relay',
  'plan',
  'specialists',
  'review',
  'revision',
  'converge',
  'done',
] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

export const STEER_TARGETS = [
  'r2',
  'synthesis',
  'next_round',
  'interrupt',
  'specialists',
  'review',
  'revision',
  'converge',
  'next_step',
] as const;
export type SteerTarget = (typeof STEER_TARGETS)[number];

export const CIRCUIT_STATES = [
  'closed',
  'open_quota',
  'open_infra',
  'open_auth',
  'half_open',
] as const;
export type CircuitState = (typeof CIRCUIT_STATES)[number];

/** Safe model identifier validation — blocks flag injection & shell chars */
export const SafeModelIdSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/, 'Invalid model ID format');

export const MAX_RELAY_STEPS = 6;
/** Longest job the owner can give an agent in own words. */
export const MAX_JOB_CHARS = 200;

export const RelayStepConfigSchema = z.object({
  agentId: ProviderIdSchema,
  /** A short name for the step. */
  role: z.string().min(1).max(60),
  /** What to do in this step, when the owner wrote it in own words. */
  job: z.string().trim().min(1).max(MAX_JOB_CHARS).optional(),
});
export type RelayStepConfig = z.infer<typeof RelayStepConfigSchema>;

export const CouncilConfigSchema = z.object({
  maxRounds: z.number().int().min(2).max(4).default(2),
  anonymizePeers: z.boolean().default(true),
  lens: CouncilLensSchema.default('balanced'),
  moderator: z.union([ProviderIdSchema, z.literal('auto')]).default('auto'),
});
export type CouncilConfig = z.infer<typeof CouncilConfigSchema>;

export const AttachmentInputSchema = z.object({
  filename: z.string().min(1).max(200),
  /** Every text file is sent as `text/plain`. */
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'text/plain']),
  dataBase64: z.string().min(1).max(8 * 1024 * 1024),
  sizeBytes: z.number().int().min(1).max(5 * 1024 * 1024),
});
export type AttachmentInput = z.infer<typeof AttachmentInputSchema>;

export interface AttachmentRecord {
  id: string;
  messageId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  createdAt: number;
}

/** A picture or text file as clients see it. `GET /api/attachments/:id` returns the content itself. */
export type AttachmentInfo = Pick<
  AttachmentRecord,
  'id' | 'messageId' | 'filename' | 'mimeType' | 'sizeBytes'
> & {
  /** Set when agents only got the beginning and the end of a long text file. */
  shortened?: boolean;
};

export interface ProfileRecord {
  id: string;
  name: string;
  kind: 'user_default' | 'project';
  contentMd: string;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadRecord {
  id: string;
  title: string;
  defaultAgents: ProviderId[];
  defaultMode: RunMode;
  defaultQuality: QualityTier;
  councilConfig: CouncilConfig;
  relayConfig: RelayStepConfig[];
  briefMd: string;
  briefUpdatedAt: number | null;
  profileId: string | null;
  useUserProfile: boolean;
  pinned: boolean;
  archived: boolean;
  lastReadSeq: number;
  /** The project folder agents may read in this conversation. */
  workspaceId: string | null;
  /** Web search is switched on in this conversation. */
  webAccess: boolean;
  /** Agents may suggest changes to the files of that folder. */
  changeFiles: boolean;
  /** Ids of the connections that are on here. Absent: none. */
  connections?: string[];
  /** Whether its AIs have a computer of their own here. Absent: that was never switched on. */
  machine?: ThreadMachine;
  planCheck: PlanCheck;
  /** The saved team that was chosen here, as it was then. */
  team?: ThreadTeam | null;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadSummary extends ThreadRecord {
  activeRunId: string | null;
  /** `queued` while every agent of the run waits for a free place. */
  activeRunStatus: RunStatus | null;
  latestSeq: number;
  unreadCount: number;
  hasPendingDecision: boolean;
  /** Files that wait for the owner's yes. */
  changedFiles: number;
  /** Steps in connections that wait for the owner's yes. Absent: none. */
  waitingCalls?: number;
  messageCount: number;
}

export interface RunRecord {
  id: string;
  threadId: string;
  triggerMsgId: string | null;
  idempotencyKey: string | null;
  mode: RunMode;
  quality: QualityTier;
  selectedAgents: ProviderId[];
  moderatorAgent: ProviderId | null;
  configSnapshot: Record<string, unknown>;
  promptBundleVersion: string;
  status: RunStatus;
  currentRound: number;
  errorCode: string | null;
  errorMessage: string | null;
  serverBootId: string | null;
  parentTurnId: string | null;
  forkedFromRunId: string | null;
  startedAt: number;
  finishedAt: number | null;
  planJson: string | null;
  artifactMd: string | null;
}

export interface RunRoundRecord {
  id: string;
  runId: string;
  roundIndex: number;
  roundKind: RoundKind;
  labelMapJson: string | null;
  status: 'pending' | 'running' | 'completed' | 'aborted' | 'interrupted' | 'failed';
  startedAt: number | null;
  finishedAt: number | null;
}

export const DecisionOptionSchema = z.object({
  id: z.string().min(1).max(40),
  label: z.string().min(1).max(120),
  description: z.string().max(240).optional(),
  recommended: z.boolean().optional(),
  action: z.enum(['followup', 'another_round', 'apply_brief']).default('followup'),
  promptText: z.string().max(1000).optional(),
});
export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const DecisionCardSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  prompt: z.string().min(1).max(300),
  options: z.array(DecisionOptionSchema).min(2).max(4),
  resolvedOptionId: z.string().optional(),
  resolvedLabel: z.string().optional(),
  resolvedAt: z.number().optional(),
});
export type DecisionCard = z.infer<typeof DecisionCardSchema>;

export const CritiqueVerdictSchema = z.object({
  stance: z.enum(['kept', 'revised', 'merged']),
  refuted_by: z.string().max(64).optional(),
  ranking: z.array(z.string().max(64)).max(5).optional(),
  confidence: z.number().min(0).max(1).optional(),
  top_risk: z.string().max(400).optional(),
});
export type CritiqueVerdict = z.infer<typeof CritiqueVerdictSchema>;

export const TeamPlanSubtaskSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(160),
  owner: ProviderIdSchema,
  role: z.string().min(1).max(80),
  instructions: z.string().min(1).max(4000),
  dependsOn: z.array(z.string().min(1).max(64)).max(8).default([]),
  /** Files this part will change, relative to the project folder. Missing in older plans. */
  files: z.array(z.string().min(1).max(300)).max(40).optional(),
});
export type TeamPlanSubtask = z.infer<typeof TeamPlanSubtaskSchema>;

export const TeamPlanSchema = z.object({
  goal: z.string().min(1).max(600),
  execution: z.enum(['solo', 'team']),
  soloAgent: ProviderIdSchema.optional(),
  needsRevisionRound: z.boolean().default(false),
  successCriteria: z.array(z.string().min(1).max(300)).max(8).default([]),
  subtasks: z.array(TeamPlanSubtaskSchema).max(8).default([]),
  sharedArtifactOutline: z.array(z.string().min(1).max(200)).max(12).default([]),
  /** What the lead would like the owner to settle first, and what the team assumes without an answer. */
  questions: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        question: z.string().min(1).max(300),
        assumption: z.string().max(300).default(''),
      }),
    )
    .max(3)
    .optional(),
});
export type TeamPlan = z.infer<typeof TeamPlanSchema>;

export const TeamReviewSchema = z.object({
  criticalGap: z.boolean(),
  gaps: z.array(z.string().min(1).max(400)).max(8).default([]),
  patchedSections: z
    .array(
      z.object({
        section: z.string().min(1).max(160),
        patch: z.string().min(1).max(4000),
      }),
    )
    .max(8)
    .default([]),
  /** Problems in single files that a teammate changed. Missing in older reviews. */
  files: z
    .array(z.object({ path: z.string().min(1).max(300), problem: z.string().min(1).max(400) }))
    .max(40)
    .optional(),
  /** Files whose earlier problems are solved in the version this reviewer was sent. */
  solvedFiles: z.array(z.string().min(1).max(300)).max(40).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type TeamReview = z.infer<typeof TeamReviewSchema>;

export const RouteDecisionTeamPlanItemSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(160),
  owner: ProviderIdSchema,
  role: z.string().min(1).max(80),
});
export type RouteDecisionTeamPlanItem = z.infer<typeof RouteDecisionTeamPlanItemSchema>;

export const NOT_READY_REASONS = [
  'limit',
  'login',
  'rest',
  'missing',
  'broken',
  'pictures',
  'paid',
  // Of linked AIs. `company`: nothing may be spent, and its answers cost nothing by now. `too_small`: for teamwork.
  'company',
  'gone',
  'off',
  'not_here',
  'away',
  'too_small',
] as const;

/** An agent that was asked for or chosen but does not answer, and why. */
export const LeftOutSchema = z.object({
  agent: ProviderIdSchema,
  why: z.enum(NOT_READY_REASONS),
  untilMs: z.number().optional(),
  /** Who does its steps instead, in a relay of a saved team. */
  standIns: z.array(ProviderIdSchema).max(MAX_AGENTS_PER_RUN).optional(),
});
export type LeftOut = z.infer<typeof LeftOutSchema>;

export const RouteDecisionSchema = z.object({
  policy: RoutingPolicySchema,
  outcome: z.enum(ROUTE_OUTCOMES),
  provider: ProviderIdSchema.optional(),
  agents: z.array(ProviderIdSchema).min(1).max(MAX_AGENTS_PER_RUN),
  resolvedMode: RunModeSchema,
  quality: QualityTierSchema,
  taskClass: TaskClassSchema,
  confidence: z.number().min(0).max(1),
  source: RouteSourceSchema,
  reason: z.string().min(1).max(240),
  teamPlan: z.array(RouteDecisionTeamPlanItemSchema).max(8).optional(),
  /** Agents the owner asked for that cannot take part. */
  leftOut: z.array(LeftOutSchema).max(MAX_AGENTS_PER_RUN).optional(),
  /** The agent Auto chose first, when another one answers in its place. */
  insteadOf: LeftOutSchema.optional(),
});
export type RouteDecision = z.infer<typeof RouteDecisionSchema>;

export const RouterLlmDecisionSchema = z.object({
  outcome: z.enum(ROUTE_OUTCOMES),
  provider: ProviderIdSchema.optional(),
  agents: z.array(ProviderIdSchema).min(1).max(MAX_AGENTS_PER_RUN).optional(),
  resolvedMode: RunModeSchema.optional(),
  quality: QualityTierSchema.optional(),
  taskClass: TaskClassSchema,
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1).max(240),
});
export type RouterLlmDecision = z.infer<typeof RouterLlmDecisionSchema>;

export const WORK_ITEM_STATUSES = [
  'pending',
  'running',
  'completed',
  'failed',
  'reassigned',
  'skipped',
] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

export interface WorkItemRecord {
  id: string;
  runId: string;
  subtaskId: string;
  title: string;
  owner: ProviderId;
  role: string;
  instructions: string;
  status: WorkItemStatus;
  messageId: string | null;
  createdAt: number;
  updatedAt: number;
}

export const SynthesisVerdictSchema = z.object({
  consensus: z.enum(['unanimous', 'majority', 'split']),
  confidence: z.number().min(0).max(1).optional(),
  dissent_by: z.array(ProviderIdSchema).optional(),
  dissent_note: z.string().max(400).optional(),
  open_questions: z.array(z.string().max(300)).max(6).optional(),
  recommended_action: z.string().max(600).optional(),
  needs_another_round: z.boolean().optional(),
  decision_card: DecisionCardSchema.optional(),
  brief_patch: z.string().max(6000).optional(),
});
export type SynthesisVerdict = z.infer<typeof SynthesisVerdictSchema>;

export interface MessageRecord {
  id: string;
  threadId: string;
  runId: string | null;
  roundId: string | null;
  role: 'user' | 'assistant' | 'system';
  kind: MessageKind;
  agentId: ProviderId | null;
  transportMode: TransportMode | null;
  modelId: string | null;
  stepRoleLabel: string | null;
  content: string;
  thinking: string;
  parsedVerdictJson: string | null;
  status: MessageStatus;
  errorCode: string | null;
  errorDetail: string | null;
  starred: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  ttftMs: number | null;
  latencyMs: number | null;
  estimatedCostUsd: number | null;
  /** Web pages the answer relied on. */
  citations: Citation[];
  /** What the agent used, or was refused, while answering. */
  activity: ToolActivity[];
  /** When the agent began to wait because too many were at work. Null when it did not have to. */
  queuedAt: number | null;
  /** When that wait ended and the work began. Stays null when it was stopped before. */
  gotPlaceAt: number | null;
  /** Of a question: the owner typed these words, and no button, shortcut, workflow or task sent them. */
  typed?: true;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderCapabilities {
  supportsImages: boolean;
  supportsJsonSchema: boolean;
  /** What this transport can be allowed to use. Absent means chat only. */
  access?: AgentAccess;
  /** Whether it can use connections. Absent: this transport cannot. `too_old`: a newer version of the program could. */
  connections?: 'yes' | 'too_old';
  /** The same for a workspace. */
  machine?: 'yes' | 'too_old';
  models: {
    fast: string;
    deep: string;
  };
}

export interface ProviderHealth {
  provider: ProviderId;
  enabled: boolean;
  transport: TransportMode;
  ready: boolean;
  cliBinary?: string;
  cliVersion?: string;
  authStatus: 'ok' | 'expired' | 'missing' | 'unknown';
  circuitState: CircuitState;
  resetsAtMs: number | null;
  cooldownUntilMs: number | null;
  hasApiFallback: boolean;
  capabilities: ProviderCapabilities;
  lastCheckedAt: number;
  lastErrorCode?: string;
  detail?: string;
  /** Only of a linked AI, and missing when it is not linked here any more. */
  linked?: LinkedView;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  /** Thinking that an API bills like output but does not count as output. */
  thinkingTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
  /** The price is not known. `costUsd` then counts for the spending limits only and is not shown. */
  costIsAssumed?: true;
}

export type AdapterEvent =
  | { type: 'init'; provider: ProviderId; transport: TransportMode; model: string }
  /** What a linked AI does before its first word. */
  | { type: 'stage'; stage: AnswerStage }
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'rate_limit'; status: 'allowed' | 'limited'; rateLimitType?: string; resetsAtMs?: number; message?: string; utilization?: number }
  | { type: 'citation'; citation: Citation }
  | { type: 'activity'; activity: ToolActivity }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; fullText: string; thinking: string; durationMs: number; ttftMs?: number; usage?: TokenUsage }
  | { type: 'error'; code: string; message: string; retryable: boolean; resetsAtMs?: number };

export interface AdapterTurnRequest {
  runId: string;
  threadId: string;
  provider: ProviderId;
  systemPrompt: string;
  prompt: string;
  quality: QualityTier;
  modelOverride?: string;
  transportOverride?: TransportMode;
  jsonSchema?: Record<string, unknown>;
  attachments?: AttachmentRecord[];
  /** What the agent may use on this turn. Absent means chat only. */
  access?: TurnAccess;
  /**
   * Texts and differences from the project folder, and the rules for suggesting changes to it. They
   * are not part of `prompt` and `systemPrompt`, because only the plan's own CLI may get them: the
   * registry joins them in there and drops them from every turn that goes to the paid API.
   */
  projectText?: string;
  changeRules?: string;
  /** Never moved to the paid API: when the plan cannot answer, the turn fails. */
  planOnly?: boolean;
  /** The way to the connections of this turn, or to its workspace. It holds a key, so it is never logged or stored. */
  gateway?: TurnGateway;
  /**
   * The same question in less room, counted like the room of the reader. Null when nothing is left that can go. Only a
   * linked AI has this: its server may count more tokens than the app did, and then the question is built again.
   */
  shorter?(room: number): Pick<AdapterTurnRequest, 'systemPrompt' | 'prompt' | 'projectText' | 'changeRules'> | null;
  maxOutputTokens?: number;
  /** Absent: no limit. At 0 nothing may be spent. */
  maxBudgetUsd?: number;
  wallTimeoutMs?: number;
  stallTimeoutMs?: number;
  signal: AbortSignal;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly transport: TransportMode;
  readonly capabilities: ProviderCapabilities;
  healthCheck(): Promise<ProviderHealth>;
  streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void>;
  /** Asks the provider how much of the plan is left. Null when it cannot say. */
  readUsage?(): Promise<UsageWindow[] | null>;
  dispose?(): Promise<void>;
}

export interface ThreadSSEEvent {
  seq: number;
  threadId: string;
  runId?: string;
  type:
    | 'run.started'
    | 'run.routed'
    | 'run.notice'
    | 'run.degraded'
    | 'round.started'
    | 'round.completed'
    | 'message.started'
    | 'message.place'
    | 'message.thinking'
    | 'message.delta'
    | 'message.done'
    | 'message.activity'
    /** `MessageStage`: what a linked AI does before its first word, and what it did not get to read. */
    | 'message.stage'
    | 'steer.queued'
    | 'steer.applied'
    | 'decision.resolved'
    | 'brief.updated'
    | 'thread.updated'
    | 'provider.status'
    | 'usage.updated'
    | 'waiting.updated'
    | 'run.paused'
    | 'run.completed'
    | 'run.interrupted'
    | 'team.plan'
    | 'team.plan.waiting'
    | 'team.plan.approved'
    | 'team.subtask.started'
    | 'team.subtask.done'
    | 'team.subtask.reassigned'
    | 'team.question'
    | 'team.review'
    | 'team.converged'
    /** `{files}`: how many wait for the owner. The page then loads the sets; no text is in an event. */
    | 'changes.updated'
    /** `{ messageId, waiting }`: a step in a connection began, ended or waits for the owner. */
    | 'tools.updated'
    /** `{id, state}` and nothing: only a reason to load the conversation's workflows and task again. */
    | 'workflow.updated'
    | 'schedule.updated'
    /** Nothing in it: a suggestion to remember something came or was answered. The page then loads what is remembered. */
    | 'memory.updated'
    /** `MachineNews`: how it stands with the workspace of the conversation. */
    | 'machine.updated'
    /** `{ step }`: a `MachineStep` that began or ended. */
    | 'machine_step.updated'
    | 'sync_required';
  payload: Record<string, unknown>;
  createdAt: number;
}

/** Body of `POST /api/runs/:id/plan`, the owner's answer to a waiting team plan. */
export const PlanDecisionSchema = z.object({
  /** `solo` drops the team and lets the lead answer alone. Stopping uses the normal stop route. */
  action: z.enum(['approve', 'solo']),
  /** New owner per subtask id. */
  owners: z.record(z.string().min(1).max(64), ProviderIdSchema).optional(),
  /** Subtask ids to leave out. */
  remove: z.array(z.string().min(1).max(64)).max(8).optional(),
  /** The owner's answers by the id of the plan's question. */
  answers: z.record(z.string().min(1).max(64), z.string().trim().max(1000)).optional(),
  /** Passed to every agent as a note from the user. */
  note: z.string().trim().max(4000).optional(),
});
export type PlanDecision = z.infer<typeof PlanDecisionSchema>;
