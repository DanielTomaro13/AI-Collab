import { z } from 'zod';

export const PROVIDER_IDS = ['antigravity', 'claude', 'grok'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const ProviderIdSchema = z.enum(PROVIDER_IDS);

export const TRANSPORT_MODES = ['cli-oneshot', 'acp-stdio', 'api', 'mock'] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const RUN_MODES = ['parallel', 'council', 'relay'] as const;
export type RunMode = (typeof RUN_MODES)[number];
export const RunModeSchema = z.enum(RUN_MODES);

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
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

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

export const RelayStepConfigSchema = z.object({
  agentId: ProviderIdSchema,
  role: z.string().min(1).max(60),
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
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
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
  workspaceId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadSummary extends ThreadRecord {
  activeRunId: string | null;
  activeRunStatus: RunStatus | null;
  latestSeq: number;
  unreadCount: number;
  hasPendingDecision: boolean;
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
  createdAt: number;
  updatedAt: number;
}

export interface ProviderCapabilities {
  supportsImages: boolean;
  supportsJsonSchema: boolean;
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
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
}

export type AdapterEvent =
  | { type: 'init'; provider: ProviderId; transport: TransportMode; model: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'rate_limit'; status: 'allowed' | 'limited'; rateLimitType?: string; resetsAtMs?: number; message?: string }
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
  maxOutputTokens?: number;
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
  dispose?(): Promise<void>;
}

export interface ThreadSSEEvent {
  seq: number;
  threadId: string;
  runId?: string;
  type:
    | 'run.started'
    | 'run.notice'
    | 'run.degraded'
    | 'round.started'
    | 'round.completed'
    | 'message.started'
    | 'message.thinking'
    | 'message.delta'
    | 'message.done'
    | 'steer.queued'
    | 'steer.applied'
    | 'decision.resolved'
    | 'brief.updated'
    | 'thread.updated'
    | 'provider.status'
    | 'run.paused'
    | 'run.completed'
    | 'run.interrupted'
    | 'sync_required';
  payload: Record<string, unknown>;
  createdAt: number;
}
