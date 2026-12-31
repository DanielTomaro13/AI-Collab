import crypto from 'node:crypto';
import path from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import {
  CouncilConfigSchema,
  isBuiltIn,
  PlanCheckSchema,
  SynthesisVerdictSchema,
  type AgentMap,
  type AttachmentRecord,
  type CircuitState,
  type CouncilConfig,
  type DecisionCard,
  type MessageKind,
  type MessageRecord,
  type MessageStatus,
  type PlanCheck,
  type ProfileRecord,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
  type RoundKind,
  type RunMode,
  type RunRecord,
  type RunRoundRecord,
  type RunStatus,
  type ThreadRecord,
  type ThreadSSEEvent,
  type ThreadSummary,
  type TransportMode,
  type WorkItemRecord,
  type WorkItemStatus,
} from '../../shared/types.js';
import {
  DEFAULT_ACCESS_LIMITS,
  NO_ACCESS,
  type AgentAccess,
  type Citation,
  type ToolActivity,
} from '../../shared/access.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ThreadMachine } from '../../shared/machines.js';
import type { ProviderUsage, UsageWindow } from '../../shared/usage.js';
import type { TeamQuestion, WorkShare } from '../../shared/workload.js';
import type { YesKey } from '../connections/types.js';
import type { DbClient } from './client.js';
import { readThreadTeam } from './saved-teams.js';

// =============================================================================
// Error Types
// =============================================================================

export class RunConflictError extends AppError {
  readonly activeRunId: string;

  constructor(active: { id: string; status: string }) {
    super({
      code: ERROR_CODES.RUN_CONFLICT,
      message:
        active.status === 'paused_on_error'
          ? 'A relay waits for you in this conversation. Retry its step, leave the step out, or stop it.'
          : 'The agents are still working in this conversation.',
      status: 409,
      retryable: false,
    });
    this.name = 'RunConflictError';
    this.activeRunId = active.id;
  }
}

// =============================================================================
// Additional Record & Input Interfaces
// =============================================================================

export interface ThreadSummaryRecord {
  id: string;
  threadId: string;
  coversUntilRunId: string | null;
  summaryText: string;
  tokenEstimate: number;
  createdAt: number;
}

/** A folder the owner registered on the Mac for agents to read. */
export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  /** Opened on the Mac for suggested changes. */
  changes: boolean;
  createdAt: number;
}

export interface DailySpendRecord {
  dayUtc: string;
  costUsd: number;
  updatedAt: number;
}

export interface ActiveProcessRecord {
  pid: number;
  pgid: number;
  runId: string;
  messageId: string | null;
  provider: ProviderId;
  cmdBasename: string;
  serverBootId: string;
  startedAt: number;
}

export interface ProviderCircuitRecord {
  provider: ProviderId;
  mode: string;
  state: CircuitState;
  cooldownUntilMs: number | null;
  resetsAtMs: number | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  updatedAt: number;
}

export interface SessionRecord {
  id: string;
  tokenHash: string;
  deviceLabel: string;
  tailscaleLogin: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface PairingCodeRecord {
  id: string;
  codeHash: string;
  kind: 'qr' | 'pin';
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
}

export interface AutomationTokenRecord {
  id: string;
  label: string;
  tokenHash: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface PushSubscriptionRecord {
  id: string;
  sessionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: number;
}

export interface CreateProfileInput {
  id?: string;
  name: string;
  kind: 'user_default' | 'project';
  contentMd: string;
}

export interface CreateThreadInput {
  id?: string;
  title?: string;
  defaultAgents?: ProviderId[];
  defaultMode?: RunMode;
  defaultQuality?: QualityTier;
  councilConfig?: Partial<CouncilConfig>;
  relayConfig?: RelayStepConfig[];
  briefMd?: string;
  profileId?: string | null;
  useUserProfile?: boolean;
  workspaceId?: string | null;
  webAccess?: boolean;
  changeFiles?: boolean;
  planCheck?: PlanCheck;
}

export interface UpdateThreadInput {
  title?: string;
  defaultAgents?: ProviderId[];
  defaultMode?: RunMode;
  defaultQuality?: QualityTier;
  councilConfig?: CouncilConfig;
  relayConfig?: RelayStepConfig[];
  profileId?: string | null;
  useUserProfile?: boolean;
  pinned?: boolean;
  archived?: boolean;
  workspaceId?: string | null;
  webAccess?: boolean;
  changeFiles?: boolean;
  planCheck?: PlanCheck;
}

export interface CreateRunInput {
  id?: string;
  threadId: string;
  triggerMsgId?: string | null;
  idempotencyKey?: string | null;
  mode: RunMode;
  quality: QualityTier;
  selectedAgents: ProviderId[];
  moderatorAgent?: ProviderId | null;
  configSnapshot?: Record<string, unknown>;
  promptBundleVersion?: string;
  status?: RunStatus;
  serverBootId?: string | null;
  parentTurnId?: string | null;
  forkedFromRunId?: string | null;
}

export interface CreateRunResult {
  run: RunRecord;
  deduplicated: boolean;
}

export interface CreateRoundInput {
  id?: string;
  runId: string;
  roundIndex: number;
  roundKind: RoundKind;
  labelMapJson?: string | null;
  status?: RunRoundRecord['status'];
  startedAt?: number | null;
}

export interface CreateMessageInput {
  id?: string;
  threadId: string;
  runId?: string | null;
  roundId?: string | null;
  role: 'user' | 'assistant' | 'system';
  kind: MessageKind;
  agentId?: ProviderId | null;
  transportMode?: TransportMode | null;
  modelId?: string | null;
  stepRoleLabel?: string | null;
  content?: string;
  thinking?: string;
  parsedVerdictJson?: string | null;
  status?: MessageStatus;
  errorCode?: string | null;
  errorDetail?: string | null;
  starred?: boolean;
  /** The owner typed it, and no button, shortcut or task sent it. */
  typed?: boolean;
}

export interface MessageDeltaUpdate {
  messageId: string;
  contentDelta?: string;
  thinkingDelta?: string;
}

export interface FinalizeMessageInput {
  status: Exclude<MessageStatus, 'streaming'>;
  content?: string;
  thinking?: string;
  parsedVerdictJson?: string | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  ttftMs?: number | null;
  latencyMs?: number | null;
  estimatedCostUsd?: number | null;
  citations?: Citation[];
  activity?: ToolActivity[];
}

export interface CreateAttachmentInput {
  id?: string;
  messageId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
}

export interface CreateThreadSummaryInput {
  id?: string;
  threadId: string;
  coversUntilRunId?: string | null;
  summaryText: string;
  tokenEstimate: number;
}

export interface AppendEventInput {
  threadId: string;
  runId?: string | null;
  type: ThreadSSEEvent['type'];
  payload: Record<string, unknown>;
  createdAt?: number;
}

export interface ReconcileBootResult {
  interruptedRuns: RunRecord[];
  interruptedMessageIds: string[];
  appendedEvents: ThreadSSEEvent[];
}

export interface CreateSessionInput {
  id?: string;
  tokenHash: string;
  deviceLabel: string;
  tailscaleLogin?: string | null;
  expiresAt: number;
}

export interface CreatePairingCodeInput {
  id?: string;
  codeHash: string;
  kind: 'qr' | 'pin';
  maxAttempts?: number;
  expiresAt: number;
}

export type PairingConsumeResult =
  | { ok: true; record: PairingCodeRecord }
  | { ok: false; reason: 'expired_or_missing' | 'invalid' | 'locked'; attemptsRemaining: number };

export interface CreateAutomationTokenInput {
  id?: string;
  label: string;
  tokenHash: string;
  scopes: string[];
}

export interface CreatePushSubscriptionInput {
  id?: string;
  sessionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

// =============================================================================
// Internal Row Shapes & Mappers
// =============================================================================

interface ProfileRow {
  id: string;
  name: string;
  kind: 'user_default' | 'project';
  content_md: string;
  created_at: number;
  updated_at: number;
}

type ProjectRow = Omit<ProjectRecord, 'changes'> & { changes: number };

interface ThreadRow {
  id: string;
  title: string;
  default_agents: string;
  default_mode: RunMode;
  default_quality: QualityTier;
  council_config: string;
  relay_config: string;
  brief_md: string;
  brief_updated_at: number | null;
  profile_id: string | null;
  use_user_profile: number;
  pinned: number;
  archived: number;
  last_read_seq: number;
  workspace_id: string | null;
  web_access: number;
  change_files: number;
  connections_json: string | null;
  machine_json: string | null;
  plan_check: string;
  team_json: string | null;
  created_at: number;
  updated_at: number;
}

interface ThreadSummaryQueryRow extends ThreadRow {
  active_run_id: string | null;
  active_run_status: RunStatus | null;
  latest_seq: number;
  unread_count: number;
  message_count: number;
  changed_files: number;
  waiting_calls: number;
  latest_synthesis_verdict: string | null;
}

interface RunRow {
  id: string;
  thread_id: string;
  trigger_msg_id: string | null;
  idempotency_key: string | null;
  mode: RunMode;
  quality: QualityTier;
  selected_agents: string;
  moderator_agent: ProviderId | null;
  config_snapshot: string;
  prompt_bundle_version: string;
  status: RunStatus;
  current_round: number;
  error_code: string | null;
  error_message: string | null;
  server_boot_id: string | null;
  parent_turn_id: string | null;
  forked_from_run_id: string | null;
  started_at: number;
  finished_at: number | null;
  plan_json: string | null;
  artifact_md: string | null;
}

interface WorkItemRow {
  id: string;
  run_id: string;
  subtask_id: string;
  title: string;
  owner: ProviderId;
  role: string;
  instructions: string;
  status: WorkItemStatus;
  message_id: string | null;
  created_at: number;
  updated_at: number;
}

interface RunRoundRow {
  id: string;
  run_id: string;
  round_index: number;
  round_kind: RoundKind;
  label_map_json: string | null;
  status: RunRoundRecord['status'];
  started_at: number | null;
  finished_at: number | null;
}

interface MessageRow {
  id: string;
  thread_id: string;
  run_id: string | null;
  round_id: string | null;
  role: 'user' | 'assistant' | 'system';
  kind: MessageKind;
  agent_id: ProviderId | null;
  transport_mode: TransportMode | null;
  model_id: string | null;
  step_role_label: string | null;
  content: string;
  thinking: string;
  parsed_verdict_json: string | null;
  status: MessageStatus;
  error_code: string | null;
  error_detail: string | null;
  starred: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  ttft_ms: number | null;
  latency_ms: number | null;
  estimated_cost_usd: number | null;
  citations_json: string | null;
  activity_json: string | null;
  queued_at: number | null;
  got_place_at: number | null;
  typed: number;
  created_at: number;
  updated_at: number;
}

interface AttachmentRow {
  id: string;
  message_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  created_at: number;
}

interface ThreadSummaryRow {
  id: string;
  thread_id: string;
  covers_until_run_id: string | null;
  summary_text: string;
  token_estimate: number;
  created_at: number;
}

interface RunEventRow {
  seq: number;
  thread_id: string;
  run_id: string | null;
  event_type: ThreadSSEEvent['type'];
  payload_json: string;
  created_at: number;
}

interface ActiveProcessRow {
  pid: number;
  pgid: number;
  run_id: string;
  message_id: string | null;
  provider: ProviderId;
  cmd_basename: string;
  server_boot_id: string;
  started_at: number;
}

interface ProviderCircuitRow {
  provider: ProviderId;
  mode: string;
  state: CircuitState;
  cooldown_until_ms: number | null;
  resets_at_ms: number | null;
  consecutive_failures: number;
  last_error_code: string | null;
  updated_at: number;
}

interface SessionRow {
  id: string;
  token_hash: string;
  device_label: string;
  tailscale_login: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
}

interface PairingCodeRow {
  id: string;
  code_hash: string;
  kind: 'qr' | 'pin';
  attempts: number;
  max_attempts: number;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

interface AutomationTokenRow {
  id: string;
  label: string;
  token_hash: string;
  scopes: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

interface PushSubscriptionRow {
  id: string;
  session_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: number;
}

interface DailySpendRow {
  day_utc: string;
  cost_usd: number;
  updated_at: number;
}

const DEFAULT_COUNCIL_CONFIG: CouncilConfig = CouncilConfigSchema.parse({});
const DEFAULT_AGENTS: ProviderId[] = ['antigravity', 'claude', 'grok'];

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getUtcDayString(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function hasUnresolvedDecisionCard(verdictJson: string | null): boolean {
  if (!verdictJson) return false;
  const parsed = safeJsonParse<unknown>(verdictJson, null);
  const res = SynthesisVerdictSchema.safeParse(parsed);
  if (!res.success || !res.data.decision_card) return false;
  return !res.data.decision_card.resolvedOptionId;
}

function mapProfile(row: ProfileRow): ProfileRecord {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    contentMd: row.content_md,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapThread(row: ThreadRow): ThreadRecord {
  const councilRaw = safeJsonParse<unknown>(row.council_config, {});
  const councilParsed = CouncilConfigSchema.safeParse(councilRaw);
  const connections = Object.keys(safeJsonParse<object>(row.connections_json, {})).sort();
  const machine = safeJsonParse<ThreadMachine | null>(row.machine_json, null);
  return {
    id: row.id,
    title: row.title,
    defaultAgents: safeJsonParse<ProviderId[]>(row.default_agents, [...DEFAULT_AGENTS]),
    defaultMode: row.default_mode,
    defaultQuality: row.default_quality,
    councilConfig: councilParsed.success ? councilParsed.data : { ...DEFAULT_COUNCIL_CONFIG },
    relayConfig: safeJsonParse<RelayStepConfig[]>(row.relay_config, []),
    briefMd: row.brief_md,
    briefUpdatedAt: row.brief_updated_at,
    profileId: row.profile_id,
    useUserProfile: row.use_user_profile === 1,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    lastReadSeq: row.last_read_seq,
    workspaceId: row.workspace_id,
    webAccess: row.web_access === 1,
    changeFiles: row.change_files === 1,
    ...(connections.length > 0 ? { connections } : {}),
    ...(machine ? { machine: { isOn: machine.isOn === true, knowsYou: machine.knowsYou === true } } : {}),
    planCheck: PlanCheckSchema.catch('deep').parse(row.plan_check),
    team: readThreadTeam(row.team_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    triggerMsgId: row.trigger_msg_id,
    idempotencyKey: row.idempotency_key,
    mode: row.mode,
    quality: row.quality,
    selectedAgents: safeJsonParse<ProviderId[]>(row.selected_agents, []),
    moderatorAgent: row.moderator_agent,
    configSnapshot: safeJsonParse<Record<string, unknown>>(row.config_snapshot, {}),
    promptBundleVersion: row.prompt_bundle_version,
    status: row.status,
    currentRound: row.current_round,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    serverBootId: row.server_boot_id,
    parentTurnId: row.parent_turn_id,
    forkedFromRunId: row.forked_from_run_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    planJson: row.plan_json ?? null,
    artifactMd: row.artifact_md ?? null,
  };
}

function mapWorkItem(row: WorkItemRow): WorkItemRecord {
  return {
    id: row.id,
    runId: row.run_id,
    subtaskId: row.subtask_id,
    title: row.title,
    owner: row.owner,
    role: row.role,
    instructions: row.instructions,
    status: row.status,
    messageId: row.message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRunRound(row: RunRoundRow): RunRoundRecord {
  return {
    id: row.id,
    runId: row.run_id,
    roundIndex: row.round_index,
    roundKind: row.round_kind,
    labelMapJson: row.label_map_json,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function mapMessage(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    runId: row.run_id,
    roundId: row.round_id,
    role: row.role,
    kind: row.kind,
    agentId: row.agent_id,
    transportMode: row.transport_mode,
    modelId: row.model_id,
    stepRoleLabel: row.step_role_label,
    content: row.content,
    thinking: row.thinking,
    parsedVerdictJson: row.parsed_verdict_json,
    status: row.status,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    starred: row.starred === 1,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    ttftMs: row.ttft_ms,
    latencyMs: row.latency_ms,
    estimatedCostUsd: row.estimated_cost_usd,
    citations: safeJsonParse<Citation[]>(row.citations_json, []),
    activity: safeJsonParse<ToolActivity[]>(row.activity_json, []),
    queuedAt: row.queued_at,
    gotPlaceAt: row.got_place_at,
    ...(row.typed === 1 ? { typed: true as const } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapThreadSummaryRecord(row: ThreadSummaryRow): ThreadSummaryRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    coversUntilRunId: row.covers_until_run_id,
    summaryText: row.summary_text,
    tokenEstimate: row.token_estimate,
    createdAt: row.created_at,
  };
}

function mapRunEvent(row: RunEventRow): ThreadSSEEvent {
  return {
    seq: row.seq,
    threadId: row.thread_id,
    ...(row.run_id ? { runId: row.run_id } : {}),
    type: row.event_type,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

function mapActiveProcess(row: ActiveProcessRow): ActiveProcessRecord {
  return {
    pid: row.pid,
    pgid: row.pgid,
    runId: row.run_id,
    messageId: row.message_id,
    provider: row.provider,
    cmdBasename: row.cmd_basename,
    serverBootId: row.server_boot_id,
    startedAt: row.started_at,
  };
}

function mapCircuitState(row: ProviderCircuitRow): ProviderCircuitRecord {
  return {
    provider: row.provider,
    mode: row.mode,
    state: row.state,
    cooldownUntilMs: row.cooldown_until_ms,
    resetsAtMs: row.resets_at_ms,
    consecutiveFailures: row.consecutive_failures,
    lastErrorCode: row.last_error_code,
    updatedAt: row.updated_at,
  };
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    deviceLabel: row.device_label,
    tailscaleLogin: row.tailscale_login,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

function mapPairingCode(row: PairingCodeRow): PairingCodeRecord {
  return {
    id: row.id,
    codeHash: row.code_hash,
    kind: row.kind,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
  };
}

function mapAutomationToken(row: AutomationTokenRow): AutomationTokenRecord {
  return {
    id: row.id,
    label: row.label,
    tokenHash: row.token_hash,
    scopes: safeJsonParse<string[]>(row.scopes, []),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

function mapPushSubscription(row: PushSubscriptionRow): PushSubscriptionRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    createdAt: row.created_at,
  };
}

/** Events that do not make a conversation unread. */
const NOT_NEWS = `'message.delta', 'message.thinking', 'message.activity', 'message.place', 'message.stage',
  'thread.updated', 'waiting.updated', 'changes.updated', 'tools.updated', 'workflow.updated',
  'schedule.updated', 'memory.updated', 'machine.updated', 'machine_step.updated'`;

// =============================================================================
// Repository Implementation
// =============================================================================

export class Repository {
  /**
   * `attachmentsDir` is where pictures and added files are now. Their rows hold the path from when
   * they were stored, which is another one after the data folder was moved or copied to another Mac.
   */
  constructor(
    readonly db: DbClient,
    private readonly attachmentsDir?: string,
  ) {}

  // ---------------------------------------------------------------------------
  // Profiles CRUD
  // ---------------------------------------------------------------------------

  createProfile(input: CreateProfileInput): ProfileRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO profiles (id, name, kind, content_md, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.kind,
      input.contentMd,
      now,
      now,
    );
    return {
      id,
      name: input.name,
      kind: input.kind,
      contentMd: input.contentMd,
      createdAt: now,
      updatedAt: now,
    };
  }

  getProfile(id: string): ProfileRecord | undefined {
    const row = this.db.get<ProfileRow>('SELECT * FROM profiles WHERE id = ?', id);
    return row ? mapProfile(row) : undefined;
  }

  getUserDefaultProfile(): ProfileRecord | undefined {
    const row = this.db.get<ProfileRow>(
      `SELECT * FROM profiles WHERE kind = 'user_default' ORDER BY updated_at DESC LIMIT 1`,
    );
    return row ? mapProfile(row) : undefined;
  }

  listProfiles(kind?: 'user_default' | 'project'): ProfileRecord[] {
    const rows = kind
      ? this.db.all<ProfileRow>(
          'SELECT * FROM profiles WHERE kind = ? ORDER BY updated_at DESC',
          kind,
        )
      : this.db.all<ProfileRow>('SELECT * FROM profiles ORDER BY kind ASC, updated_at DESC');
    return rows.map(mapProfile);
  }

  updateProfile(
    id: string,
    patch: { name?: string; contentMd?: string },
  ): ProfileRecord | undefined {
    const existing = this.getProfile(id);
    if (!existing) return undefined;

    const now = Date.now();
    const nextName = patch.name ?? existing.name;
    const nextContent = patch.contentMd ?? existing.contentMd;
    this.db.run(
      'UPDATE profiles SET name = ?, content_md = ?, updated_at = ? WHERE id = ?',
      nextName,
      nextContent,
      now,
      id,
    );
    return {
      ...existing,
      name: nextName,
      contentMd: nextContent,
      updatedAt: now,
    };
  }

  deleteProfile(id: string): boolean {
    const res = this.db.run('DELETE FROM profiles WHERE id = ?', id);
    return Number(res.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Threads CRUD
  // ---------------------------------------------------------------------------

  createThread(input: CreateThreadInput = {}): ThreadRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    const title = input.title?.trim() || 'New Conversation';
    const defaultAgents = input.defaultAgents ?? [...DEFAULT_AGENTS];
    const defaultMode = input.defaultMode ?? 'parallel';
    const defaultQuality = input.defaultQuality ?? 'fast';
    const councilConfig = CouncilConfigSchema.parse(input.councilConfig ?? {});
    const relayConfig = input.relayConfig ?? [];
    const briefMd = input.briefMd ?? '';
    const briefUpdatedAt = briefMd.length > 0 ? now : null;
    const profileId = input.profileId ?? null;
    const useUserProfile = input.useUserProfile ?? true;
    const workspaceId = input.workspaceId ?? null;
    const webAccess = input.webAccess ?? false;
    const changeFiles = input.changeFiles ?? false;
    const planCheck = input.planCheck ?? 'deep';

    this.db.run(
      `INSERT INTO threads (
         id, title, default_agents, default_mode, default_quality,
         council_config, relay_config, brief_md, brief_updated_at,
         profile_id, use_user_profile, pinned, archived, last_read_seq,
         workspace_id, web_access, change_files, plan_check, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?)`,
      id,
      title,
      JSON.stringify(defaultAgents),
      defaultMode,
      defaultQuality,
      JSON.stringify(councilConfig),
      JSON.stringify(relayConfig),
      briefMd,
      briefUpdatedAt,
      profileId,
      useUserProfile ? 1 : 0,
      workspaceId,
      webAccess ? 1 : 0,
      changeFiles ? 1 : 0,
      planCheck,
      now,
      now,
    );

    return {
      id,
      title,
      defaultAgents,
      defaultMode,
      defaultQuality,
      councilConfig,
      relayConfig,
      briefMd,
      briefUpdatedAt,
      profileId,
      useUserProfile,
      pinned: false,
      archived: false,
      lastReadSeq: 0,
      workspaceId,
      webAccess,
      changeFiles,
      planCheck,
      team: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  getThread(id: string): ThreadRecord | undefined {
    const row = this.db.get<ThreadRow>('SELECT * FROM threads WHERE id = ?', id);
    return row ? mapThread(row) : undefined;
  }

  threadExists(id: string): boolean {
    return this.db.get('SELECT 1 FROM threads WHERE id = ?', id) !== undefined;
  }

  listThreads(opts?: { includeArchived?: boolean }): ThreadRecord[] {
    const rows = opts?.includeArchived
      ? this.db.all<ThreadRow>(
          'SELECT * FROM threads ORDER BY archived ASC, pinned DESC, updated_at DESC',
        )
      : this.db.all<ThreadRow>(
          'SELECT * FROM threads WHERE archived = 0 ORDER BY pinned DESC, updated_at DESC',
        );
    return rows.map(mapThread);
  }

  listThreadSummaries(opts?: {
    includeArchived?: boolean;
    onlyArchived?: boolean;
    onlyActiveOrUnread?: boolean;
  }): ThreadSummary[] {
    const whereClause = opts?.onlyArchived
      ? 'WHERE t.archived = 1'
      : opts?.includeArchived
        ? ''
        : 'WHERE t.archived = 0';
    const rows = this.db.all<ThreadSummaryQueryRow>(
      `SELECT
         t.*,
         (
           SELECT r.id FROM runs r
           WHERE r.thread_id = t.id
             AND r.status IN ('queued', 'running', 'waiting_steer', 'paused_on_error')
           ORDER BY r.started_at DESC
           LIMIT 1
         ) AS active_run_id,
         (
           SELECT CASE
             WHEN r.status = 'running'
               AND EXISTS (
                 SELECT 1 FROM messages m WHERE m.run_id = r.id AND m.status = 'streaming'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM messages m
                 WHERE m.run_id = r.id AND m.status = 'streaming'
                   AND (m.queued_at IS NULL OR m.got_place_at IS NOT NULL)
               )
             THEN 'queued' ELSE r.status END
           FROM runs r
           WHERE r.thread_id = t.id
             AND r.status IN ('queued', 'running', 'waiting_steer', 'paused_on_error')
           ORDER BY r.started_at DESC
           LIMIT 1
         ) AS active_run_status,
         COALESCE((SELECT MAX(e.seq) FROM run_events e WHERE e.thread_id = t.id), 0) AS latest_seq,
         (
           SELECT COUNT(*) FROM run_events e
           WHERE e.thread_id = t.id
             AND e.seq > t.last_read_seq
             AND e.event_type NOT IN (${NOT_NEWS})
         ) AS unread_count,
         (
           SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id
         ) AS message_count,
         (
           SELECT COUNT(*) FROM changed_files f JOIN change_sets s ON s.id = f.set_id
           WHERE s.thread_id = t.id AND s.status = 'open' AND f.left_out = 0
         ) AS changed_files,
         (
           SELECT COUNT(*) FROM tool_calls c WHERE c.thread_id = t.id AND c.state = 'waiting'
         ) AS waiting_calls,
         (
           SELECT m.parsed_verdict_json FROM messages m
           WHERE m.thread_id = t.id
             AND m.kind = 'synthesis'
             AND m.parsed_verdict_json IS NOT NULL
           ORDER BY m.created_at DESC
           LIMIT 1
         ) AS latest_synthesis_verdict
       FROM threads t
       ${whereClause}
       ORDER BY t.archived ASC, t.pinned DESC, t.updated_at DESC`,
    );

    const summaries: ThreadSummary[] = rows.map((row) => ({
      ...mapThread(row),
      activeRunId: row.active_run_id ?? null,
      activeRunStatus: row.active_run_status ?? null,
      latestSeq: Number(row.latest_seq ?? 0),
      unreadCount: Number(row.unread_count ?? 0),
      hasPendingDecision: hasUnresolvedDecisionCard(row.latest_synthesis_verdict),
      changedFiles: Number(row.changed_files ?? 0),
      ...(row.waiting_calls > 0 ? { waitingCalls: row.waiting_calls } : {}),
      messageCount: Number(row.message_count ?? 0),
    }));

    if (opts?.onlyActiveOrUnread) {
      return summaries.filter(
        (s) => s.activeRunId !== null || s.unreadCount > 0 || s.hasPendingDecision || s.changedFiles > 0,
      );
    }

    return summaries;
  }

  updateThread(id: string, patch: UpdateThreadInput): ThreadRecord | undefined {
    const existing = this.getThread(id);
    if (!existing) return undefined;

    // Tidying up is no news in the conversation, so it keeps its place in the list.
    const tidied = Object.keys(patch).every((key) => ['title', 'pinned', 'archived'].includes(key));
    const now = tidied ? existing.updatedAt : Date.now();
    const next: ThreadRecord = {
      ...existing,
      title: patch.title !== undefined ? patch.title : existing.title,
      defaultAgents: patch.defaultAgents !== undefined ? patch.defaultAgents : existing.defaultAgents,
      defaultMode: patch.defaultMode !== undefined ? patch.defaultMode : existing.defaultMode,
      defaultQuality:
        patch.defaultQuality !== undefined ? patch.defaultQuality : existing.defaultQuality,
      councilConfig:
        patch.councilConfig !== undefined
          ? CouncilConfigSchema.parse(patch.councilConfig)
          : existing.councilConfig,
      relayConfig: patch.relayConfig !== undefined ? patch.relayConfig : existing.relayConfig,
      profileId: patch.profileId !== undefined ? patch.profileId : existing.profileId,
      useUserProfile:
        patch.useUserProfile !== undefined ? patch.useUserProfile : existing.useUserProfile,
      pinned: patch.pinned !== undefined ? patch.pinned : existing.pinned,
      archived: patch.archived !== undefined ? patch.archived : existing.archived,
      workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : existing.workspaceId,
      webAccess: patch.webAccess ?? existing.webAccess,
      // The yes was for the folder that was chosen before.
      changeFiles:
        patch.changeFiles ??
        (existing.changeFiles &&
          (patch.workspaceId === undefined || patch.workspaceId === existing.workspaceId)),
      planCheck: patch.planCheck ?? existing.planCheck,
      updatedAt: now,
    };

    this.db.run(
      `UPDATE threads SET
         title = ?, default_agents = ?, default_mode = ?, default_quality = ?,
         council_config = ?, relay_config = ?, profile_id = ?, use_user_profile = ?,
         pinned = ?, archived = ?, workspace_id = ?, web_access = ?, change_files = ?,
         plan_check = ?, updated_at = ?
       WHERE id = ?`,
      next.title,
      JSON.stringify(next.defaultAgents),
      next.defaultMode,
      next.defaultQuality,
      JSON.stringify(next.councilConfig),
      JSON.stringify(next.relayConfig),
      next.profileId,
      next.useUserProfile ? 1 : 0,
      next.pinned ? 1 : 0,
      next.archived ? 1 : 0,
      next.workspaceId,
      next.webAccess ? 1 : 0,
      next.changeFiles ? 1 : 0,
      next.planCheck,
      now,
      id,
    );

    return next;
  }

  updateBrief(threadId: string, briefMd: string): ThreadRecord | undefined {
    const existing = this.getThread(threadId);
    if (!existing) return undefined;
    const now = Date.now();
    this.db.run(
      'UPDATE threads SET brief_md = ?, brief_updated_at = ?, updated_at = ? WHERE id = ?',
      briefMd,
      now,
      now,
      threadId,
    );
    return {
      ...existing,
      briefMd,
      briefUpdatedAt: now,
      updatedAt: now,
    };
  }

  markRead(threadId: string, seq?: number): ThreadRecord | undefined {
    return this.db.transaction(() => {
      const existing = this.getThread(threadId);
      if (!existing) return undefined;

      const targetSeq = seq !== undefined ? seq : this.getLatestSeq(threadId);
      const nextSeq = Math.max(existing.lastReadSeq, targetSeq);
      this.db.run('UPDATE threads SET last_read_seq = ? WHERE id = ?', nextSeq, threadId);
      return { ...existing, lastReadSeq: nextSeq };
    });
  }

  pinThread(threadId: string, pinned: boolean): ThreadRecord | undefined {
    return this.updateThread(threadId, { pinned });
  }

  archiveThread(threadId: string, archived: boolean): ThreadRecord | undefined {
    return this.updateThread(threadId, { archived });
  }

  renameThread(threadId: string, title: string): ThreadRecord | undefined {
    return this.updateThread(threadId, { title });
  }

  deleteThread(threadId: string): boolean {
    const res = this.db.run('DELETE FROM threads WHERE id = ?', threadId);
    return Number(res.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Runs & Rounds CRUD
  // ---------------------------------------------------------------------------

  createRun(input: CreateRunInput): CreateRunResult {
    return this.db.transaction(() => {
      // 1. Check Idempotency-Key deduplication first (even if that run is currently active)
      if (input.idempotencyKey) {
        const existingByKey = this.db.get<RunRow>(
          'SELECT * FROM runs WHERE thread_id = ? AND idempotency_key = ?',
          input.threadId,
          input.idempotencyKey,
        );
        if (existingByKey) {
          return { run: mapRun(existingByKey), deduplicated: true };
        }
      }

      // 2. Enforce single active run per thread (paused Relay still holds the lock)
      const status: RunStatus = input.status ?? 'queued';
      if (
        status === 'queued' ||
        status === 'running' ||
        status === 'waiting_steer' ||
        status === 'paused_on_error'
      ) {
        const active = this.db.get<RunRow>(
          `SELECT * FROM runs
           WHERE thread_id = ? AND status IN ('queued', 'running', 'waiting_steer', 'paused_on_error')
           LIMIT 1`,
          input.threadId,
        );
        if (active) {
          throw new RunConflictError(active);
        }
      }

      const id = input.id ?? crypto.randomUUID();
      const now = Date.now();
      const configSnapshot = input.configSnapshot ?? {};
      const promptBundleVersion = input.promptBundleVersion ?? 'v1';

      this.db.run(
        `INSERT INTO runs (
           id, thread_id, trigger_msg_id, idempotency_key, mode, quality,
           selected_agents, moderator_agent, config_snapshot, prompt_bundle_version,
           status, current_round, error_code, error_message, server_boot_id,
           parent_turn_id, forked_from_run_id, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?, NULL)`,
        id,
        input.threadId,
        input.triggerMsgId ?? null,
        input.idempotencyKey ?? null,
        input.mode,
        input.quality,
        JSON.stringify(input.selectedAgents),
        input.moderatorAgent ?? null,
        JSON.stringify(configSnapshot),
        promptBundleVersion,
        status,
        input.serverBootId ?? null,
        input.parentTurnId ?? null,
        input.forkedFromRunId ?? null,
        now,
      );

      this.db.run('UPDATE threads SET updated_at = ? WHERE id = ?', now, input.threadId);

      const created: RunRecord = {
        id,
        threadId: input.threadId,
        triggerMsgId: input.triggerMsgId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        mode: input.mode,
        quality: input.quality,
        selectedAgents: [...input.selectedAgents],
        moderatorAgent: input.moderatorAgent ?? null,
        configSnapshot,
        promptBundleVersion,
        status,
        currentRound: 0,
        errorCode: null,
        errorMessage: null,
        serverBootId: input.serverBootId ?? null,
        parentTurnId: input.parentTurnId ?? null,
        forkedFromRunId: input.forkedFromRunId ?? null,
        startedAt: now,
        finishedAt: null,
        planJson: null,
        artifactMd: null,
      };

      return { run: created, deduplicated: false };
    });
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db.get<RunRow>('SELECT * FROM runs WHERE id = ?', id);
    return row ? mapRun(row) : undefined;
  }

  getActiveRun(threadId: string): RunRecord | undefined {
    const row = this.db.get<RunRow>(
      `SELECT * FROM runs
       WHERE thread_id = ? AND status IN ('queued', 'running', 'waiting_steer', 'paused_on_error')
       LIMIT 1`,
      threadId,
    );
    return row ? mapRun(row) : undefined;
  }

  getRunByIdempotencyKey(threadId: string, idempotencyKey: string): RunRecord | undefined {
    const row = this.db.get<RunRow>(
      'SELECT * FROM runs WHERE thread_id = ? AND idempotency_key = ?',
      threadId,
      idempotencyKey,
    );
    return row ? mapRun(row) : undefined;
  }

  /** Newest first. A negative `limit` returns every run. */
  listRuns(threadId: string, limit = 50): RunRecord[] {
    const rows = this.db.all<RunRow>(
      'SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at DESC LIMIT ?',
      threadId,
      limit,
    );
    return rows.map(mapRun);
  }

  updateRunPlan(runId: string, planJson: string | null): RunRecord | undefined {
    this.db.run('UPDATE runs SET plan_json = ? WHERE id = ?', planJson, runId);
    return this.getRun(runId);
  }

  updateRunArtifact(runId: string, artifactMd: string | null): RunRecord | undefined {
    this.db.run('UPDATE runs SET artifact_md = ? WHERE id = ?', artifactMd, runId);
    return this.getRun(runId);
  }

  createWorkItem(input: {
    id?: string;
    runId: string;
    subtaskId: string;
    title: string;
    owner: ProviderId;
    role: string;
    instructions: string;
    status?: WorkItemStatus;
    messageId?: string | null;
  }): WorkItemRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    const status = input.status ?? 'pending';
    this.db.run(
      `INSERT INTO work_items (
         id, run_id, subtask_id, title, owner, role, instructions, status, message_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.runId,
      input.subtaskId,
      input.title,
      input.owner,
      input.role,
      input.instructions,
      status,
      input.messageId ?? null,
      now,
      now,
    );
    return this.getWorkItem(id)!;
  }

  getWorkItem(id: string): WorkItemRecord | undefined {
    const row = this.db.get<WorkItemRow>('SELECT * FROM work_items WHERE id = ?', id);
    return row ? mapWorkItem(row) : undefined;
  }

  updateWorkItem(
    id: string,
    patch: {
      owner?: ProviderId;
      status?: WorkItemStatus;
      messageId?: string | null;
      title?: string;
      role?: string;
      instructions?: string;
    },
  ): WorkItemRecord | undefined {
    const existing = this.getWorkItem(id);
    if (!existing) return undefined;
    const now = Date.now();
    this.db.run(
      `UPDATE work_items SET
         owner = ?, status = ?, message_id = ?, title = ?, role = ?, instructions = ?, updated_at = ?
       WHERE id = ?`,
      patch.owner ?? existing.owner,
      patch.status ?? existing.status,
      patch.messageId !== undefined ? patch.messageId : existing.messageId,
      patch.title ?? existing.title,
      patch.role ?? existing.role,
      patch.instructions ?? existing.instructions,
      now,
      id,
    );
    return this.getWorkItem(id);
  }

  listWorkItemsByRun(runId: string): WorkItemRecord[] {
    const rows = this.db.all<WorkItemRow>(
      'SELECT * FROM work_items WHERE run_id = ? ORDER BY created_at ASC, rowid ASC',
      runId,
    );
    return rows.map(mapWorkItem);
  }

  listWorkItemsByThread(threadId: string): WorkItemRecord[] {
    const rows = this.db.all<WorkItemRow>(
      `SELECT work_items.* FROM work_items
       INNER JOIN runs ON runs.id = work_items.run_id
       WHERE runs.thread_id = ?
       ORDER BY work_items.created_at ASC, work_items.rowid ASC`,
      threadId,
    );
    return rows.map(mapWorkItem);
  }

  updateRunStatus(
    id: string,
    status: RunStatus,
    extra?: {
      currentRound?: number;
      errorCode?: string | null;
      errorMessage?: string | null;
      finishedAt?: number | null;
      moderatorAgent?: ProviderId | null;
    },
  ): RunRecord | undefined {
    return this.db.transaction(() => {
      const existing = this.getRun(id);
      if (!existing) return undefined;

      const isTerminal =
        status === 'completed' ||
        status === 'completed_degraded' ||
        status === 'aborted' ||
        status === 'interrupted' ||
        status === 'failed';

      const now = Date.now();
      const nextCurrentRound = extra?.currentRound ?? existing.currentRound;
      const nextErrorCode = extra?.errorCode !== undefined ? extra.errorCode : existing.errorCode;
      const nextErrorMessage =
        extra?.errorMessage !== undefined ? extra.errorMessage : existing.errorMessage;
      const nextModerator =
        extra?.moderatorAgent !== undefined ? extra.moderatorAgent : existing.moderatorAgent;
      const nextFinishedAt =
        extra?.finishedAt !== undefined
          ? extra.finishedAt
          : isTerminal
            ? (existing.finishedAt ?? now)
            : existing.finishedAt;

      this.db.run(
        `UPDATE runs SET
           status = ?, current_round = ?, error_code = ?, error_message = ?,
           moderator_agent = ?, finished_at = ?
         WHERE id = ?`,
        status,
        nextCurrentRound,
        nextErrorCode,
        nextErrorMessage,
        nextModerator,
        nextFinishedAt,
        id,
      );

      this.db.run('UPDATE threads SET updated_at = ? WHERE id = ?', now, existing.threadId);

      return {
        ...existing,
        status,
        currentRound: nextCurrentRound,
        errorCode: nextErrorCode,
        errorMessage: nextErrorMessage,
        moderatorAgent: nextModerator,
        finishedAt: nextFinishedAt,
      };
    });
  }

  /** Hands a run that has started to other agents. */
  updateRunAgents(
    id: string,
    selectedAgents: ProviderId[],
    configSnapshot: RunRecord['configSnapshot'],
  ): RunRecord | undefined {
    this.db.run(
      'UPDATE runs SET selected_agents = ?, config_snapshot = ? WHERE id = ?',
      JSON.stringify(selectedAgents),
      JSON.stringify(configSnapshot),
      id,
    );
    return this.getRun(id);
  }

  /**
   * Transitions any prior-boot non-terminal runs (`queued`, `running`, `waiting_steer`)
   * to `interrupted`, marks their in-flight rounds and streaming messages `interrupted`
   * (preserving partial text), and appends `run.interrupted` events atomically. A run that had
   * ended and only repeated one step goes back to how it ended. Messages that stayed open in a run
   * that has ended are closed as well; the run keeps how it ended.
   */
  reconcileStaleRunsOnBoot(currentBootId: string): ReconcileBootResult {
    return this.db.transaction(() => {
      const now = Date.now();
      const staleRows = this.db.all<RunRow>(
        `SELECT * FROM runs
         WHERE status IN ('queued', 'running', 'waiting_steer')
           AND (server_boot_id IS NULL OR server_boot_id != ?)`,
        currentBootId,
      );

      const interruptedRuns: RunRecord[] = [];
      const interruptedMessageIds: string[] = [];
      const appendedEvents: ThreadSSEEvent[] = [];
      const closeOpenWork = (run: Pick<RunRecord, 'id' | 'threadId'>, hasEnded: boolean): string[] =>
        this.closeOpenWork(run, 'interrupted', hasEnded).messages.map(({ id }) => id);

      for (const row of staleRows) {
        const end = this.endBeforeRepeatedStep(row.id) ?? {
          status: 'interrupted' as const,
          errorCode: row.error_code ?? 'INTERNAL_ERROR',
          errorMessage:
            row.error_message ??
            (row.status === 'waiting_steer'
              ? 'AI-Collab restarted while the plan was waiting for your answer. Send your message again.'
              : 'AI-Collab restarted before the answer was finished.'),
          finishedAt: now,
        };
        this.db.run(
          `UPDATE runs
           SET status = ?, error_code = ?, error_message = ?, finished_at = ?
           WHERE id = ?`,
          end.status,
          end.errorCode,
          end.errorMessage,
          end.finishedAt,
          row.id,
        );

        interruptedMessageIds.push(...closeOpenWork({ id: row.id, threadId: row.thread_id }, false));

        const event = this.appendEvent({
          threadId: row.thread_id,
          runId: row.id,
          type: 'run.interrupted',
          payload: {
            runId: row.id,
            reason: 'server_restart',
            previousBootId: row.server_boot_id,
            currentBootId,
          },
          createdAt: now,
        });
        appendedEvents.push(event);

        interruptedRuns.push(this.getRun(row.id)!);
      }

      // The end of a message can be missing although its run has ended, as after a full disk.
      const leftOpen = this.db.all<{ id: string; threadId: string }>(
        `SELECT DISTINCT r.id, r.thread_id AS threadId
         FROM messages m JOIN runs r ON r.id = m.run_id
         WHERE m.status = 'streaming' AND (r.server_boot_id IS NULL OR r.server_boot_id != ?)`,
        currentBootId,
      );
      for (const run of leftOpen) interruptedMessageIds.push(...closeOpenWork(run, true));

      return { interruptedRuns, interruptedMessageIds, appendedEvents };
    });
  }

  /**
   * Closes what is still open in a run that nobody works on any more: its rounds, the parts of a
   * team, and the messages that were being written, which keep the text they have. Returns what it
   * closed.
   */
  closeOpenWork(
    run: Pick<RunRecord, 'id' | 'threadId'>,
    status: 'interrupted' | 'aborted',
    hasEnded = false,
  ): { rounds: RunRoundRecord[]; parts: WorkItemRecord[]; messages: MessageRecord[] } {
    return this.db.transaction(() => {
      const now = Date.now();
      const rounds = this.listRounds(run.id).filter((r) => r.status === 'pending' || r.status === 'running');
      const parts = this.listWorkItemsByRun(run.id).filter(
        (item) => item.status === 'pending' || item.status === 'running' || item.status === 'reassigned',
      );
      const messages = this.listMessagesByRun(run.id).filter((m) => m.status === 'streaming');

      this.db.run(
        `UPDATE run_rounds
         SET status = ?, finished_at = ?
         WHERE run_id = ? AND status IN ('pending', 'running')`,
        status,
        now,
        run.id,
      );
      this.db.run(
        `UPDATE work_items
         SET status = CASE status WHEN 'pending' THEN 'skipped' ELSE 'failed' END, updated_at = ?
         WHERE run_id = ? AND status IN ('pending', 'running', 'reassigned')`,
        now,
        run.id,
      );
      if (messages.length > 0) {
        // Nobody measured these answers, so they took until the last event of the run. A run that has
        // ended may have events from long after, so there they took until they were last written to.
        this.db.run(
          `UPDATE messages
           SET status = ?, updated_at = ?,
             latency_ms = CASE WHEN queued_at IS NULL OR got_place_at IS NOT NULL THEN
               max(0, CASE WHEN ? THEN updated_at
                 ELSE (SELECT max(created_at) FROM run_events WHERE thread_id = ? AND run_id = ?) END
                 - coalesce(got_place_at, created_at)) END
           WHERE run_id = ? AND status = 'streaming'`,
          status,
          now,
          hasEnded ? 1 : 0,
          run.threadId,
          run.id,
          run.id,
        );
      }

      return {
        rounds: rounds.map((r) => this.getRound(r.id)!),
        parts: parts.map((item) => this.getWorkItem(item.id)!),
        messages: messages.map((m) => this.getMessage(m.id)!),
      };
    });
  }

  /** How a run had ended, when no round of it is open again. Then only one step was repeated. */
  private endBeforeRepeatedStep(
    runId: string,
  ): Pick<RunRecord, 'status' | 'errorCode' | 'errorMessage' | 'finishedAt'> | null {
    if (this.listRounds(runId).some((r) => r.status === 'pending' || r.status === 'running')) {
      return null;
    }
    const last = this.listEventsForRun(runId).findLast(
      ({ type }) => type === 'run.completed' || type === 'run.interrupted',
    );
    return last?.type === 'run.completed' ? ((last.payload.run as RunRecord | undefined) ?? null) : null;
  }

  createRound(input: CreateRoundInput): RunRoundRecord {
    const id = input.id ?? crypto.randomUUID();
    const status = input.status ?? 'pending';
    const startedAt = input.startedAt ?? (status === 'running' ? Date.now() : null);

    this.db.run(
      `INSERT INTO run_rounds (
         id, run_id, round_index, round_kind, label_map_json, status, started_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      input.runId,
      input.roundIndex,
      input.roundKind,
      input.labelMapJson ?? null,
      status,
      startedAt,
    );

    return {
      id,
      runId: input.runId,
      roundIndex: input.roundIndex,
      roundKind: input.roundKind,
      labelMapJson: input.labelMapJson ?? null,
      status,
      startedAt,
      finishedAt: null,
    };
  }

  getRound(id: string): RunRoundRecord | undefined {
    const row = this.db.get<RunRoundRow>('SELECT * FROM run_rounds WHERE id = ?', id);
    return row ? mapRunRound(row) : undefined;
  }

  listRounds(runId: string): RunRoundRecord[] {
    const rows = this.db.all<RunRoundRow>(
      'SELECT * FROM run_rounds WHERE run_id = ? ORDER BY round_index ASC',
      runId,
    );
    return rows.map(mapRunRound);
  }

  listRoundsByThread(threadId: string): RunRoundRecord[] {
    const rows = this.db.all<RunRoundRow>(
      `SELECT rr.* FROM run_rounds rr JOIN runs r ON r.id = rr.run_id
       WHERE r.thread_id = ? ORDER BY r.started_at DESC, r.id, rr.round_index ASC`,
      threadId,
    );
    return rows.map(mapRunRound);
  }

  updateRoundStatus(
    id: string,
    status: RunRoundRecord['status'],
    extra?: {
      labelMapJson?: string | null;
      startedAt?: number | null;
      finishedAt?: number | null;
    },
  ): RunRoundRecord | undefined {
    const existing = this.getRound(id);
    if (!existing) return undefined;

    const now = Date.now();
    const isTerminal =
      status === 'completed' ||
      status === 'aborted' ||
      status === 'interrupted' ||
      status === 'failed';

    const nextLabelMap =
      extra?.labelMapJson !== undefined ? extra.labelMapJson : existing.labelMapJson;
    const nextStartedAt =
      extra?.startedAt !== undefined
        ? extra.startedAt
        : status === 'running'
          ? (existing.startedAt ?? now)
          : existing.startedAt;
    const nextFinishedAt =
      extra?.finishedAt !== undefined
        ? extra.finishedAt
        : isTerminal
          ? (existing.finishedAt ?? now)
          : existing.finishedAt;

    this.db.run(
      `UPDATE run_rounds
       SET status = ?, label_map_json = ?, started_at = ?, finished_at = ?
       WHERE id = ?`,
      status,
      nextLabelMap,
      nextStartedAt,
      nextFinishedAt,
      id,
    );

    return {
      ...existing,
      status,
      labelMapJson: nextLabelMap,
      startedAt: nextStartedAt,
      finishedAt: nextFinishedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Messages & Attachments CRUD
  // ---------------------------------------------------------------------------

  createMessage(input: CreateMessageInput): MessageRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    const content = input.content ?? '';
    const thinking = input.thinking ?? '';
    const status = input.status ?? 'completed';
    const starred = input.starred ?? false;

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO messages (
           id, thread_id, run_id, round_id, role, kind, agent_id,
           transport_mode, model_id, step_role_label, content, thinking,
           parsed_verdict_json, status, error_code, error_detail, starred,
           input_tokens, output_tokens, cached_tokens, ttft_ms, latency_ms,
           estimated_cost_usd, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        id,
        input.threadId,
        input.runId ?? null,
        input.roundId ?? null,
        input.role,
        input.kind,
        input.agentId ?? null,
        input.transportMode ?? null,
        input.modelId ?? null,
        input.stepRoleLabel ?? null,
        content,
        thinking,
        input.parsedVerdictJson ?? null,
        status,
        input.errorCode ?? null,
        input.errorDetail ?? null,
        starred ? 1 : 0,
        now,
        now,
      );
      if (input.typed) this.db.run('UPDATE messages SET typed = 1 WHERE id = ?', id);

      // Something new in an archived conversation brings it back to the list.
      this.db.run('UPDATE threads SET updated_at = ?, archived = 0 WHERE id = ?', now, input.threadId);
    });

    return {
      id,
      threadId: input.threadId,
      runId: input.runId ?? null,
      roundId: input.roundId ?? null,
      role: input.role,
      kind: input.kind,
      agentId: input.agentId ?? null,
      transportMode: input.transportMode ?? null,
      modelId: input.modelId ?? null,
      stepRoleLabel: input.stepRoleLabel ?? null,
      content,
      thinking,
      parsedVerdictJson: input.parsedVerdictJson ?? null,
      status,
      errorCode: input.errorCode ?? null,
      errorDetail: input.errorDetail ?? null,
      starred,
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
      ...(input.typed ? { typed: true as const } : {}),
      createdAt: now,
      updatedAt: now,
    };
  }

  getMessage(id: string): MessageRecord | undefined {
    const row = this.db.get<MessageRow>('SELECT * FROM messages WHERE id = ?', id);
    return row ? mapMessage(row) : undefined;
  }

  /**
   * The questions of a conversation that can have the same words as this one, and which of them the owner typed. Other
   * blanks and capitals change the size of a text by far less than this, and a long conversation need not be read whole.
   */
  listQuestionsLike(threadId: string, question: string): { content: string; typed: boolean }[] {
    const bytes = Buffer.byteLength(question);
    return this.db
      .all<{ content: string; typed: number }>(
        `SELECT content, typed FROM messages WHERE thread_id = ? AND role = 'user' AND kind = 'prompt'
           AND octet_length(content) BETWEEN ? AND ?`,
        threadId,
        Math.floor(bytes / 3) - 100,
        bytes * 3 + 100,
      )
      .map(({ content, typed }) => ({ content, typed: typed === 1 }));
  }

  listMessages(
    threadId: string,
    opts?: { limit?: number; beforeCreatedAt?: number; runId?: string },
  ): MessageRecord[] {
    const clauses: string[] = ['thread_id = ?'];
    const params: SQLInputValue[] = [threadId];

    if (opts?.runId) {
      clauses.push('run_id = ?');
      params.push(opts.runId);
    }
    if (opts?.beforeCreatedAt !== undefined) {
      clauses.push('created_at < ?');
      params.push(opts.beforeCreatedAt);
    }

    const where = clauses.join(' AND ');
    if (opts?.limit !== undefined) {
      const rows = this.db.all<MessageRow>(
        `SELECT * FROM (
           SELECT * FROM messages WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) ORDER BY created_at ASC`,
        ...params,
        opts.limit,
      );
      return rows.map(mapMessage);
    }

    const rows = this.db.all<MessageRow>(
      `SELECT * FROM messages WHERE ${where} ORDER BY created_at ASC, rowid ASC`,
      ...params,
    );
    return rows.map(mapMessage);
  }

  listMessagesByRun(runId: string): MessageRecord[] {
    const rows = this.db.all<MessageRow>(
      'SELECT * FROM messages WHERE run_id = ? ORDER BY created_at ASC, rowid ASC',
      runId,
    );
    return rows.map(mapMessage);
  }

  /**
   * Flushes a batch of streaming content/thinking deltas in a single `BEGIN IMMEDIATE`
   * transaction to minimize WAL write pressure during concurrent multi-agent streaming.
   */
  appendDeltaBatch(updates: readonly MessageDeltaUpdate[]): void {
    if (updates.length === 0) return;

    this.db.transaction(() => {
      const now = Date.now();
      const stmt = this.db.db.prepare(
        `UPDATE messages
         SET content = content || ?,
             thinking = thinking || ?,
             updated_at = ?
         WHERE id = ?`,
      );

      for (const u of updates) {
        const cDelta = u.contentDelta ?? '';
        const tDelta = u.thinkingDelta ?? '';
        if (cDelta.length === 0 && tDelta.length === 0) continue;
        stmt.run(cDelta, tDelta, now, u.messageId);
      }
    });
  }

  finalizeMessage(id: string, input: FinalizeMessageInput): MessageRecord | undefined {
    return this.db.transaction(() => {
      const existing = this.getMessage(id);
      if (!existing) return undefined;

      const now = Date.now();
      const next: MessageRecord = {
        ...existing,
        status: input.status,
        content: input.content !== undefined ? input.content : existing.content,
        thinking: input.thinking !== undefined ? input.thinking : existing.thinking,
        parsedVerdictJson:
          input.parsedVerdictJson !== undefined
            ? input.parsedVerdictJson
            : existing.parsedVerdictJson,
        errorCode: input.errorCode !== undefined ? input.errorCode : existing.errorCode,
        errorDetail: input.errorDetail !== undefined ? input.errorDetail : existing.errorDetail,
        inputTokens: input.inputTokens !== undefined ? input.inputTokens : existing.inputTokens,
        outputTokens: input.outputTokens !== undefined ? input.outputTokens : existing.outputTokens,
        cachedTokens: input.cachedTokens !== undefined ? input.cachedTokens : existing.cachedTokens,
        ttftMs: input.ttftMs !== undefined ? input.ttftMs : existing.ttftMs,
        latencyMs: input.latencyMs !== undefined ? input.latencyMs : existing.latencyMs,
        estimatedCostUsd:
          input.estimatedCostUsd !== undefined
            ? input.estimatedCostUsd
            : existing.estimatedCostUsd,
        citations: input.citations ?? existing.citations,
        activity: input.activity ?? existing.activity,
        updatedAt: now,
      };

      this.db.run(
        `UPDATE messages SET
           status = ?, content = ?, thinking = ?, parsed_verdict_json = ?,
           error_code = ?, error_detail = ?, input_tokens = ?, output_tokens = ?,
           cached_tokens = ?, ttft_ms = ?, latency_ms = ?, estimated_cost_usd = ?,
           citations_json = ?, activity_json = ?, updated_at = ?
         WHERE id = ?`,
        next.status,
        next.content,
        next.thinking,
        next.parsedVerdictJson,
        next.errorCode,
        next.errorDetail,
        next.inputTokens,
        next.outputTokens,
        next.cachedTokens,
        next.ttftMs,
        next.latencyMs,
        next.estimatedCostUsd,
        next.citations.length > 0 ? JSON.stringify(next.citations) : null,
        next.activity.length > 0 ? JSON.stringify(next.activity) : null,
        now,
        id,
      );

      this.db.run('UPDATE threads SET updated_at = ? WHERE id = ?', now, existing.threadId);

      return next;
    });
  }

  /** The agent of this message waits for a free place since `at`, or got one then. */
  updateMessagePlace(id: string, waiting: boolean, at: number): void {
    this.db.run(
      `UPDATE messages SET ${waiting ? 'queued_at' : 'got_place_at'} = ?, updated_at = ? WHERE id = ?`,
      at,
      at,
      id,
    );
  }

  /** Saves what a turn has used so far, while its text is still streaming. */
  updateMessageSources(
    id: string,
    sources: { citations: readonly Citation[]; activity: readonly ToolActivity[] },
  ): void {
    this.db.run(
      'UPDATE messages SET citations_json = ?, activity_json = ?, updated_at = ? WHERE id = ?',
      sources.citations.length > 0 ? JSON.stringify(sources.citations) : null,
      sources.activity.length > 0 ? JSON.stringify(sources.activity) : null,
      Date.now(),
      id,
    );
  }

  starMessage(id: string, starred: boolean): MessageRecord | undefined {
    const existing = this.getMessage(id);
    if (!existing) return undefined;
    const now = Date.now();
    this.db.run(
      'UPDATE messages SET starred = ?, updated_at = ? WHERE id = ?',
      starred ? 1 : 0,
      now,
      id,
    );
    return { ...existing, starred, updatedAt: now };
  }

  // ---------------------------------------------------------------------------
  // Access limits, project folders and plan usage
  // ---------------------------------------------------------------------------

  getAccessLimit(provider: ProviderId): AgentAccess {
    const row = this.db.get<{ web: number; files: number; changes: number }>(
      'SELECT web, files, changes FROM provider_access WHERE provider = ?',
      provider,
    );
    return row
      ? { web: row.web === 1, files: row.files === 1, changes: row.changes === 1 }
      : { ...(isBuiltIn(provider) ? DEFAULT_ACCESS_LIMITS[provider] : NO_ACCESS) };
  }

  setAccessLimit(provider: ProviderId, limit: AgentAccess): void {
    this.db.run(
      `INSERT INTO provider_access (provider, web, files, changes, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET web = excluded.web, files = excluded.files,
         changes = excluded.changes, updated_at = excluded.updated_at`,
      provider,
      limit.web ? 1 : 0,
      limit.files ? 1 : 0,
      limit.changes ? 1 : 0,
      Date.now(),
    );
  }

  getWorkShare(provider: ProviderId): WorkShare {
    return (
      this.db.get<{ share: WorkShare }>('SELECT share FROM provider_share WHERE provider = ?', provider)?.share ??
      'normal'
    );
  }

  setWorkShare(provider: ProviderId, share: WorkShare): void {
    this.db.run(
      `INSERT INTO provider_share (provider, share, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET share = excluded.share, updated_at = excluded.updated_at`,
      provider,
      share,
      Date.now(),
    );
  }

  createTeamQuestion(input: Pick<TeamQuestion, 'runId' | 'from' | 'to' | 'question'>): TeamQuestion {
    const question = { id: crypto.randomUUID(), ...input, answer: null, answerMessageId: null, createdAt: Date.now() };
    this.db.run(
      'INSERT INTO team_questions (id, run_id, from_agent, to_agent, question, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      question.id,
      question.runId,
      question.from,
      question.to,
      question.question,
      question.createdAt,
    );
    return question;
  }

  answerTeamQuestion(id: string, answer: string, answerMessageId: string): void {
    this.db.run(
      'UPDATE team_questions SET answer = ?, answer_message_id = ? WHERE id = ?',
      answer,
      answerMessageId,
      id,
    );
  }

  listTeamQuestions(threadId: string): TeamQuestion[] {
    return this.db.all<TeamQuestion>(
      `SELECT q.id, q.run_id AS runId, q.from_agent AS "from", q.to_agent AS "to", q.question, q.answer,
              q.answer_message_id AS answerMessageId, q.created_at AS createdAt
         FROM team_questions q JOIN runs r ON r.id = q.run_id
        WHERE r.thread_id = ? ORDER BY q.created_at ASC, q.rowid ASC`,
      threadId,
    );
  }

  createProject(input: { name: string; path: string }): ProjectRecord {
    const project = { id: crypto.randomUUID(), ...input, changes: false, createdAt: Date.now() };
    this.db.run(
      'INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)',
      project.id,
      project.name,
      project.path,
      project.createdAt,
    );
    return project;
  }

  getProject(id: string): ProjectRecord | undefined {
    const row = this.db.get<ProjectRow>(
      'SELECT id, name, path, changes, created_at AS createdAt FROM projects WHERE id = ?',
      id,
    );
    return row && { ...row, changes: row.changes === 1 };
  }

  listProjects(): ProjectRecord[] {
    return this.db
      .all<ProjectRow>(
        'SELECT id, name, path, changes, created_at AS createdAt FROM projects ORDER BY name COLLATE NOCASE, id',
      )
      .map((row) => ({ ...row, changes: row.changes === 1 }));
  }

  /** Opens a folder for suggested changes or closes it. Only the command on the Mac does this. */
  setProjectChanges(id: string, changes: boolean): void {
    this.db.run('UPDATE projects SET changes = ? WHERE id = ?', changes ? 1 : 0, id);
  }

  /** Conversations that used the folder keep working, without file access. */
  deleteProject(id: string): boolean {
    return this.db.transaction(() => {
      this.db.run('UPDATE threads SET workspace_id = NULL, change_files = 0 WHERE workspace_id = ?', id);
      return this.db.run('DELETE FROM projects WHERE id = ?', id).changes > 0;
    });
  }

  upsertUsageWindow(provider: ProviderId, window: UsageWindow): void {
    this.db.run(
      `INSERT INTO provider_usage (provider, window_key, label, utilization, resets_at_ms, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, window_key) DO UPDATE SET label = excluded.label,
         utilization = excluded.utilization, resets_at_ms = excluded.resets_at_ms,
         updated_at = excluded.updated_at`,
      provider,
      window.key,
      window.label,
      window.utilization,
      window.resetsAtMs,
      window.updatedAt,
    );
  }

  listUsageWindows(provider: ProviderId): UsageWindow[] {
    return this.db.all<UsageWindow>(
      `SELECT window_key AS key, label, utilization, resets_at_ms AS resetsAtMs, updated_at AS updatedAt
       FROM provider_usage WHERE provider = ? ORDER BY window_key`,
      provider,
    );
  }

  /** For a complete report: limits the provider no longer mentions are forgotten. */
  replaceUsageWindows(provider: ProviderId, windows: readonly UsageWindow[]): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM provider_usage WHERE provider = ?', provider);
      for (const window of windows) this.upsertUsageWindow(provider, window);
    });
  }

  /** Finished answers and their tokens per provider since a moment. */
  getProviderTotals(sinceMs: number): AgentMap<ProviderUsage['last7Days']> {
    const rows = this.db.all<ProviderUsage['last7Days'] & { provider: ProviderId }>(
      `SELECT agent_id AS provider, COUNT(*) AS messages,
              COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(estimated_cost_usd), 0) AS costUsd
       FROM messages
       WHERE role = 'assistant' AND status = 'completed' AND agent_id IS NOT NULL AND created_at >= ?
       GROUP BY agent_id`,
      sinceMs,
    );
    // What the programs of the four report is an estimate of something that the plan already pays.
    return Object.fromEntries(
      rows.map(({ provider, costUsd, ...totals }) => [provider, isBuiltIn(provider) ? totals : { ...totals, costUsd }]),
    );
  }

  resolveDecisionCard(
    messageId: string,
    optionId: string,
    optionLabel?: string,
  ): { message: MessageRecord; decisionCard: DecisionCard } | undefined {
    return this.db.transaction(() => {
      const existing = this.getMessage(messageId);
      if (!existing) return undefined;

      if (!existing.parsedVerdictJson) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'Message does not contain a synthesis verdict or decision card.',
          status: 400,
        });
      }

      const raw = safeJsonParse<unknown>(existing.parsedVerdictJson, null);
      const parsed = SynthesisVerdictSchema.safeParse(raw);
      if (!parsed.success || !parsed.data.decision_card) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'Message does not contain a valid decision card.',
          status: 400,
        });
      }

      const card = parsed.data.decision_card;
      if (card.resolvedOptionId) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'This was already decided.',
          status: 409,
        });
      }
      const option = card.options.find((opt) => opt.id === optionId);
      if (!option) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: `Unknown decision option "${optionId}".`,
          status: 400,
        });
      }

      const now = Date.now();
      const updatedCard: DecisionCard = {
        ...card,
        resolvedOptionId: option.id,
        resolvedLabel: optionLabel ?? option.label,
        resolvedAt: now,
      };
      const updatedVerdict = {
        ...parsed.data,
        decision_card: updatedCard,
      };
      const updatedJson = JSON.stringify(updatedVerdict);

      this.db.run(
        'UPDATE messages SET parsed_verdict_json = ?, updated_at = ? WHERE id = ?',
        updatedJson,
        now,
        messageId,
      );

      return {
        message: {
          ...existing,
          parsedVerdictJson: updatedJson,
          updatedAt: now,
        },
        decisionCard: updatedCard,
      };
    });
  }

  private mapAttachment(row: AttachmentRow): AttachmentRecord {
    const { storage_path: stored } = row;
    return {
      id: row.id,
      messageId: row.message_id,
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      storagePath: this.attachmentsDir ? path.join(this.attachmentsDir, path.basename(stored)) : stored,
      createdAt: row.created_at,
    };
  }

  createAttachment(input: CreateAttachmentInput): AttachmentRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO attachments (id, message_id, filename, mime_type, size_bytes, storage_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.messageId,
      input.filename,
      input.mimeType,
      input.sizeBytes,
      input.storagePath,
      now,
    );
    return {
      id,
      messageId: input.messageId,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      storagePath: input.storagePath,
      createdAt: now,
    };
  }

  getAttachment(id: string): AttachmentRecord | undefined {
    const row = this.db.get<AttachmentRow>('SELECT * FROM attachments WHERE id = ?', id);
    return row ? this.mapAttachment(row) : undefined;
  }

  listAttachmentsByMessage(messageId: string): AttachmentRecord[] {
    const rows = this.db.all<AttachmentRow>(
      'SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at ASC',
      messageId,
    );
    return rows.map((row) => this.mapAttachment(row));
  }

  listAttachmentsByThread(threadId: string): AttachmentRecord[] {
    const rows = this.db.all<AttachmentRow>(
      `SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id
       WHERE m.thread_id = ? ORDER BY a.created_at ASC, a.rowid ASC`,
      threadId,
    );
    return rows.map((row) => this.mapAttachment(row));
  }

  // ---------------------------------------------------------------------------
  // Thread Summaries & Daily Spend
  // ---------------------------------------------------------------------------

  createThreadSummary(input: CreateThreadSummaryInput): ThreadSummaryRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO thread_summaries (
         id, thread_id, covers_until_run_id, summary_text, token_estimate, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      input.threadId,
      input.coversUntilRunId ?? null,
      input.summaryText,
      input.tokenEstimate,
      now,
    );
    return {
      id,
      threadId: input.threadId,
      coversUntilRunId: input.coversUntilRunId ?? null,
      summaryText: input.summaryText,
      tokenEstimate: input.tokenEstimate,
      createdAt: now,
    };
  }

  getLatestThreadSummary(threadId: string): ThreadSummaryRecord | undefined {
    const row = this.db.get<ThreadSummaryRow>(
      'SELECT * FROM thread_summaries WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1',
      threadId,
    );
    return row ? mapThreadSummaryRecord(row) : undefined;
  }

  listThreadSummariesHistory(threadId: string): ThreadSummaryRecord[] {
    const rows = this.db.all<ThreadSummaryRow>(
      'SELECT * FROM thread_summaries WHERE thread_id = ? ORDER BY created_at DESC',
      threadId,
    );
    return rows.map(mapThreadSummaryRecord);
  }

  /** A server can say any number. One that is none or below 0 would switch the limits off, so it does not count. */
  addSpend(costUsd: number, dayUtc: string = getUtcDayString()): DailySpendRecord {
    if (!Number.isFinite(costUsd) || costUsd < 0) return this.getDailySpend(dayUtc);
    return this.db.transaction(() => {
      const now = Date.now();
      this.db.run(
        `INSERT INTO daily_spend (day_utc, cost_usd, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(day_utc) DO UPDATE SET
           cost_usd = daily_spend.cost_usd + excluded.cost_usd,
           updated_at = excluded.updated_at`,
        dayUtc,
        costUsd,
        now,
      );
      const row = this.db.get<DailySpendRow>(
        'SELECT * FROM daily_spend WHERE day_utc = ?',
        dayUtc,
      );
      return {
        dayUtc,
        costUsd: row?.cost_usd ?? costUsd,
        updatedAt: row?.updated_at ?? now,
      };
    });
  }

  /** Takes back a part of what `addSpend` counted on that day, because the whole came to less. */
  takeBackSpend(costUsd: number, dayUtc: string): void {
    if (!Number.isFinite(costUsd) || costUsd <= 0) return;
    this.db.run('UPDATE daily_spend SET cost_usd = MAX(0, cost_usd - ?), updated_at = ? WHERE day_utc = ?', costUsd, Date.now(), dayUtc);
  }

  getDailySpend(dayUtc: string = getUtcDayString()): DailySpendRecord {
    const row = this.db.get<DailySpendRow>(
      'SELECT * FROM daily_spend WHERE day_utc = ?',
      dayUtc,
    );
    if (!row) {
      return { dayUtc, costUsd: 0, updatedAt: 0 };
    }
    return {
      dayUtc: row.day_utc,
      costUsd: row.cost_usd,
      updatedAt: row.updated_at,
    };
  }

  // ---------------------------------------------------------------------------
  // run_events & thread_event_floor
  // ---------------------------------------------------------------------------

  appendEvent(input: AppendEventInput): ThreadSSEEvent {
    const [event] = this.appendEventsBatch([input]);
    if (!event) {
      throw new Error('Failed to append run event');
    }
    return event;
  }

  appendEventsBatch(inputs: readonly AppendEventInput[]): ThreadSSEEvent[] {
    if (inputs.length === 0) return [];

    return this.db.transaction(() => {
      const stmt = this.db.db.prepare(
        `INSERT INTO run_events (thread_id, run_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );

      const events: ThreadSSEEvent[] = [];
      for (const item of inputs) {
        const createdAt = item.createdAt ?? Date.now();
        const res = stmt.run(
          item.threadId,
          item.runId ?? null,
          item.type,
          JSON.stringify(item.payload),
          createdAt,
        );
        events.push({
          seq: Number(res.lastInsertRowid),
          threadId: item.threadId,
          ...(item.runId ? { runId: item.runId } : {}),
          type: item.type,
          payload: item.payload,
          createdAt,
        });
      }

      return events;
    });
  }

  listEventsForRun(runId: string): ThreadSSEEvent[] {
    const rows = this.db.all<RunEventRow>(
      `SELECT * FROM run_events
       WHERE run_id = ?
       ORDER BY seq ASC`,
      runId,
    );
    return rows.map(mapRunEvent);
  }

  getEventsAfter(threadId: string, afterSeq: number, limit = 1000): ThreadSSEEvent[] {
    const rows = this.db.all<RunEventRow>(
      `SELECT * FROM run_events
       WHERE thread_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
      threadId,
      afterSeq,
      limit,
    );
    return rows.map(mapRunEvent);
  }

  getLatestSeq(threadId: string): number {
    const row = this.db.get<{ max_seq: number | null }>(
      'SELECT MAX(seq) AS max_seq FROM run_events WHERE thread_id = ?',
      threadId,
    );
    return Number(row?.max_seq ?? 0);
  }

  getMinRetainedSeq(threadId: string): number {
    const row = this.db.get<{ min_retained_seq: number }>(
      'SELECT min_retained_seq FROM thread_event_floor WHERE thread_id = ?',
      threadId,
    );
    return Number(row?.min_retained_seq ?? 0);
  }

  /**
   * Deletes old events. Of a conversation that nobody has read, the last one that counts as news
   * stays with what follows it, so that the conversation stays marked as unread.
   */
  pruneOldEvents(olderThanMs: number): { deletedCount: number; updatedThreads: number } {
    return this.db.transaction(() => {
      const affected = this.db.all<{ thread_id: string; max_pruned_seq: number }>(
        `WITH unread AS MATERIALIZED (
           SELECT e.thread_id, MAX(e.seq) AS last_seq
           FROM threads t JOIN run_events e ON e.thread_id = t.id AND e.seq > t.last_read_seq
           WHERE t.id IN (SELECT thread_id FROM run_events WHERE created_at < ?)
             AND e.event_type NOT IN (${NOT_NEWS})
           GROUP BY e.thread_id
         )
         SELECT e.thread_id, MAX(e.seq) AS max_pruned_seq
         FROM run_events e LEFT JOIN unread u ON u.thread_id = e.thread_id
         WHERE e.created_at < ? AND (u.last_seq IS NULL OR e.seq < u.last_seq)
         GROUP BY e.thread_id`,
        olderThanMs,
        olderThanMs,
      );

      const upsertFloor = this.db.db.prepare(
        `INSERT INTO thread_event_floor (thread_id, min_retained_seq)
         VALUES (?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           min_retained_seq = MAX(thread_event_floor.min_retained_seq, excluded.min_retained_seq)`,
      );
      const remove = this.db.db.prepare(
        'DELETE FROM run_events WHERE thread_id = ? AND seq <= ? AND created_at < ?',
      );

      let deletedCount = 0;
      for (const row of affected) {
        upsertFloor.run(row.thread_id, row.max_pruned_seq);
        deletedCount += Number(remove.run(row.thread_id, row.max_pruned_seq, olderThanMs).changes);
      }
      return { deletedCount, updatedThreads: affected.length };
    });
  }

  // ---------------------------------------------------------------------------
  // active_processes
  // ---------------------------------------------------------------------------

  registerProcess(input: ActiveProcessRecord): void {
    this.db.run(
      `INSERT OR REPLACE INTO active_processes (
         pid, pgid, run_id, message_id, provider, cmd_basename, server_boot_id, started_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.pid,
      input.pgid,
      input.runId,
      input.messageId,
      input.provider,
      input.cmdBasename,
      input.serverBootId,
      input.startedAt,
    );
  }

  unregisterProcess(pid: number): boolean {
    const res = this.db.run('DELETE FROM active_processes WHERE pid = ?', pid);
    return Number(res.changes) > 0;
  }

  listProcesses(): ActiveProcessRecord[] {
    const rows = this.db.all<ActiveProcessRow>(
      'SELECT * FROM active_processes ORDER BY started_at ASC',
    );
    return rows.map(mapActiveProcess);
  }

  listProcessesByRun(runId: string): ActiveProcessRecord[] {
    const rows = this.db.all<ActiveProcessRow>(
      'SELECT * FROM active_processes WHERE run_id = ? ORDER BY started_at ASC',
      runId,
    );
    return rows.map(mapActiveProcess);
  }

  listPriorBootProcesses(currentBootId: string): ActiveProcessRecord[] {
    const rows = this.db.all<ActiveProcessRow>(
      'SELECT * FROM active_processes WHERE server_boot_id != ? ORDER BY started_at ASC',
      currentBootId,
    );
    return rows.map(mapActiveProcess);
  }

  clearPriorBootProcesses(currentBootId: string): number {
    const res = this.db.run(
      'DELETE FROM active_processes WHERE server_boot_id != ?',
      currentBootId,
    );
    return Number(res.changes);
  }

  // ---------------------------------------------------------------------------
  // provider_circuit_state
  // ---------------------------------------------------------------------------

  getCircuitState(provider: ProviderId): ProviderCircuitRecord | undefined {
    const row = this.db.get<ProviderCircuitRow>(
      'SELECT * FROM provider_circuit_state WHERE provider = ?',
      provider,
    );
    return row ? mapCircuitState(row) : undefined;
  }

  upsertCircuitState(
    record: Omit<ProviderCircuitRecord, 'updatedAt'> & { updatedAt?: number },
  ): ProviderCircuitRecord {
    const updatedAt = record.updatedAt ?? Date.now();
    this.db.run(
      `INSERT INTO provider_circuit_state (
         provider, mode, state, cooldown_until_ms, resets_at_ms,
         consecutive_failures, last_error_code, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         mode = excluded.mode,
         state = excluded.state,
         cooldown_until_ms = excluded.cooldown_until_ms,
         resets_at_ms = excluded.resets_at_ms,
         consecutive_failures = excluded.consecutive_failures,
         last_error_code = excluded.last_error_code,
         updated_at = excluded.updated_at`,
      record.provider,
      record.mode,
      record.state,
      record.cooldownUntilMs,
      record.resetsAtMs,
      record.consecutiveFailures,
      record.lastErrorCode,
      updatedAt,
    );
    return { ...record, updatedAt };
  }

  listAllCircuitStates(): ProviderCircuitRecord[] {
    const rows = this.db.all<ProviderCircuitRow>(
      'SELECT * FROM provider_circuit_state ORDER BY provider ASC',
    );
    return rows.map(mapCircuitState);
  }

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  createSession(input: CreateSessionInput): SessionRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO sessions (
         id, token_hash, device_label, tailscale_login,
         created_at, last_seen_at, expires_at, revoked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      input.tokenHash,
      input.deviceLabel,
      input.tailscaleLogin ?? null,
      now,
      now,
      input.expiresAt,
    );
    return {
      id,
      tokenHash: input.tokenHash,
      deviceLabel: input.deviceLabel,
      tailscaleLogin: input.tailscaleLogin ?? null,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: input.expiresAt,
      revokedAt: null,
    };
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', id);
    return row ? mapSession(row) : undefined;
  }

  getSessionByTokenHash(tokenHash: string): SessionRecord | undefined {
    const row = this.db.get<SessionRow>('SELECT * FROM sessions WHERE token_hash = ?', tokenHash);
    return row ? mapSession(row) : undefined;
  }

  listActiveSessions(nowMs: number = Date.now()): SessionRecord[] {
    const rows = this.db.all<SessionRow>(
      `SELECT * FROM sessions
       WHERE revoked_at IS NULL AND expires_at > ?
       ORDER BY last_seen_at DESC`,
      nowMs,
    );
    return rows.map(mapSession);
  }

  listSessions(): SessionRecord[] {
    const rows = this.db.all<SessionRow>('SELECT * FROM sessions ORDER BY created_at DESC');
    return rows.map(mapSession);
  }

  /** The key with which this device says yes, until it is signed out. */
  yesKeyOf(sessionId: string, nowMs: number = Date.now()): YesKey | null {
    const row = this.db.get<{ yes_key_json: string | null }>(
      'SELECT yes_key_json FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?',
      sessionId,
      nowMs,
    );
    return row?.yes_key_json ? (JSON.parse(row.yes_key_json) as YesKey) : null;
  }

  setYesKey(sessionId: string, key: YesKey): void {
    this.db.run('UPDATE sessions SET yes_key_json = ? WHERE id = ? AND revoked_at IS NULL', JSON.stringify(key), sessionId);
  }

  touchSession(id: string, nowMs: number = Date.now()): void {
    this.db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', nowMs, id);
  }

  /** Ends a session. Its device gets no more notifications. */
  revokeSession(id: string, nowMs: number = Date.now()): boolean {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM push_subscriptions WHERE session_id = ?', id);
      const res = this.db.run(
        'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        nowMs,
        id,
      );
      return Number(res.changes) > 0;
    });
  }

  revokeAllSessions(nowMs: number = Date.now()): number {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM push_subscriptions');
      const res = this.db.run(
        'UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL',
        nowMs,
      );
      return Number(res.changes);
    });
  }

  // ---------------------------------------------------------------------------
  // Pairing Codes (atomic attempt counter, 5-attempt lockout, single-use burn)
  // ---------------------------------------------------------------------------

  createPairingCode(input: CreatePairingCodeInput): PairingCodeRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    const maxAttempts = input.maxAttempts ?? 5;
    this.db.run(
      `INSERT INTO pairing_codes (
         id, code_hash, kind, attempts, max_attempts, created_at, expires_at, used_at
       ) VALUES (?, ?, ?, 0, ?, ?, ?, NULL)`,
      id,
      input.codeHash,
      input.kind,
      maxAttempts,
      now,
      input.expiresAt,
    );
    return {
      id,
      codeHash: input.codeHash,
      kind: input.kind,
      attempts: 0,
      maxAttempts,
      createdAt: now,
      expiresAt: input.expiresAt,
      usedAt: null,
    };
  }

  getPairingCode(id: string): PairingCodeRecord | undefined {
    const row = this.db.get<PairingCodeRow>('SELECT * FROM pairing_codes WHERE id = ?', id);
    return row ? mapPairingCode(row) : undefined;
  }

  listActivePairingCodes(kind?: 'qr' | 'pin', nowMs: number = Date.now()): PairingCodeRecord[] {
    const rows = kind
      ? this.db.all<PairingCodeRow>(
          `SELECT * FROM pairing_codes
           WHERE kind = ? AND used_at IS NULL AND expires_at > ? AND attempts < max_attempts
           ORDER BY created_at DESC`,
          kind,
          nowMs,
        )
      : this.db.all<PairingCodeRow>(
          `SELECT * FROM pairing_codes
           WHERE used_at IS NULL AND expires_at > ? AND attempts < max_attempts
           ORDER BY created_at DESC`,
          nowMs,
        );
    return rows.map(mapPairingCode);
  }

  incrementPairingAttempt(id: string): PairingCodeRecord | undefined {
    return this.db.transaction(() => {
      const res = this.db.run(
        'UPDATE pairing_codes SET attempts = attempts + 1 WHERE id = ? AND used_at IS NULL',
        id,
      );
      if (Number(res.changes) === 0) return undefined;
      return this.getPairingCode(id);
    });
  }

  burnPairingCode(id: string, nowMs: number = Date.now()): boolean {
    const res = this.db.run(
      `UPDATE pairing_codes
       SET used_at = ?
       WHERE id = ? AND used_at IS NULL AND expires_at > ? AND attempts < max_attempts`,
      nowMs,
      id,
      nowMs,
    );
    return Number(res.changes) > 0;
  }

  /**
   * Atomically burns all currently active unused pairing codes in a single BEGIN IMMEDIATE transaction.
   */
  burnAllActivePairingCodes(nowMs: number = Date.now()): number {
    return this.db.transaction(() => {
      const res = this.db.run(
        'UPDATE pairing_codes SET used_at = ? WHERE used_at IS NULL AND expires_at > ?',
        nowMs,
        nowMs,
      );
      return Number(res.changes);
    });
  }

  /**
   * Atomically verifies active pairing code(s) of `kind` inside `BEGIN IMMEDIATE`.
   * - On match: burns the code (`used_at = now`) so it can never be reused.
   * - On mismatch: increments `attempts` atomically; permanently locks once `attempts >= max_attempts`.
   */
  verifyAndConsumePairingCode(opts: {
    kind: 'qr' | 'pin';
    matcher: (codeHash: string) => boolean;
    nowMs?: number;
  }): PairingConsumeResult {
    return this.db.transaction(() => {
      const now = opts.nowMs ?? Date.now();
      const activeRows = this.db.all<PairingCodeRow>(
        `SELECT * FROM pairing_codes
         WHERE kind = ? AND used_at IS NULL AND expires_at > ? AND attempts < max_attempts
         ORDER BY created_at DESC`,
        opts.kind,
        now,
      );

      if (activeRows.length === 0) {
        return { ok: false, reason: 'expired_or_missing', attemptsRemaining: 0 };
      }

      // Evaluate all candidates to avoid early-exit timing leaks
      let matchedRow: PairingCodeRow | undefined;
      for (const row of activeRows) {
        const isMatch = opts.matcher(row.code_hash);
        if (isMatch && !matchedRow) {
          matchedRow = row;
        }
      }

      if (matchedRow) {
        const burn = this.db.run(
          'UPDATE pairing_codes SET used_at = ? WHERE id = ? AND used_at IS NULL',
          now,
          matchedRow.id,
        );
        if (Number(burn.changes) === 1) {
          // Atomically burn all remaining active sibling pairing codes (QR + PIN)
          // in the same BEGIN IMMEDIATE transaction so one offer pairs at most one device.
          this.db.run(
            'UPDATE pairing_codes SET used_at = ? WHERE used_at IS NULL AND expires_at > ?',
            now,
            now,
          );
          return {
            ok: true,
            record: mapPairingCode({ ...matchedRow, used_at: now }),
          };
        }
        return { ok: false, reason: 'expired_or_missing', attemptsRemaining: 0 };
      }

      // Increment attempt counter on every active code of this kind
      const incStmt = this.db.db.prepare(
        'UPDATE pairing_codes SET attempts = attempts + 1 WHERE id = ? AND used_at IS NULL',
      );
      let maxRemaining = 0;
      for (const row of activeRows) {
        incStmt.run(row.id);
        const remaining = Math.max(0, row.max_attempts - (row.attempts + 1));
        if (remaining > maxRemaining) {
          maxRemaining = remaining;
        }
      }

      if (maxRemaining === 0) {
        return { ok: false, reason: 'locked', attemptsRemaining: 0 };
      }

      return { ok: false, reason: 'invalid', attemptsRemaining: maxRemaining };
    });
  }

  // ---------------------------------------------------------------------------
  // Automation Tokens (Shortcuts / Scoped Bearer Tokens)
  // ---------------------------------------------------------------------------

  createAutomationToken(input: CreateAutomationTokenInput): AutomationTokenRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO automation_tokens (
         id, label, token_hash, scopes, created_at, last_used_at, revoked_at
       ) VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      id,
      input.label,
      input.tokenHash,
      JSON.stringify(input.scopes),
      now,
    );
    return {
      id,
      label: input.label,
      tokenHash: input.tokenHash,
      scopes: [...input.scopes],
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null,
    };
  }

  getAutomationTokenByHash(tokenHash: string): AutomationTokenRecord | undefined {
    const row = this.db.get<AutomationTokenRow>(
      'SELECT * FROM automation_tokens WHERE token_hash = ?',
      tokenHash,
    );
    return row ? mapAutomationToken(row) : undefined;
  }

  listAutomationTokens(): AutomationTokenRecord[] {
    const rows = this.db.all<AutomationTokenRow>(
      'SELECT * FROM automation_tokens ORDER BY created_at DESC',
    );
    return rows.map(mapAutomationToken);
  }

  touchAutomationToken(id: string, nowMs: number = Date.now()): void {
    this.db.run('UPDATE automation_tokens SET last_used_at = ? WHERE id = ?', nowMs, id);
  }

  revokeAutomationToken(id: string, nowMs: number = Date.now()): boolean {
    const res = this.db.run(
      'UPDATE automation_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      nowMs,
      id,
    );
    return Number(res.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Push Subscriptions
  // ---------------------------------------------------------------------------

  upsertPushSubscription(input: CreatePushSubscriptionInput): PushSubscriptionRecord {
    return this.db.transaction(() => {
      const existing = this.db.get<PushSubscriptionRow>(
        'SELECT * FROM push_subscriptions WHERE endpoint = ?',
        input.endpoint,
      );
      const now = Date.now();
      if (existing) {
        this.db.run(
          `UPDATE push_subscriptions
           SET session_id = ?, p256dh = ?, auth = ?
           WHERE endpoint = ?`,
          input.sessionId,
          input.p256dh,
          input.auth,
          input.endpoint,
        );
        return {
          id: existing.id,
          sessionId: input.sessionId,
          endpoint: input.endpoint,
          p256dh: input.p256dh,
          auth: input.auth,
          createdAt: existing.created_at,
        };
      }

      const id = input.id ?? crypto.randomUUID();
      this.db.run(
        `INSERT INTO push_subscriptions (id, session_id, endpoint, p256dh, auth, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        input.sessionId,
        input.endpoint,
        input.p256dh,
        input.auth,
        now,
      );
      return {
        id,
        sessionId: input.sessionId,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        createdAt: now,
      };
    });
  }

  listPushSubscriptions(): PushSubscriptionRecord[] {
    const rows = this.db.all<PushSubscriptionRow>(
      `SELECT p.* FROM push_subscriptions p JOIN sessions s ON s.id = p.session_id
       WHERE s.revoked_at IS NULL ORDER BY p.created_at DESC`,
    );
    return rows.map(mapPushSubscription);
  }

  listPushSubscriptionsBySession(sessionId: string): PushSubscriptionRecord[] {
    const rows = this.db.all<PushSubscriptionRow>(
      'SELECT * FROM push_subscriptions WHERE session_id = ? ORDER BY created_at DESC',
      sessionId,
    );
    return rows.map(mapPushSubscription);
  }

  deletePushSubscriptionByEndpoint(endpoint: string): boolean {
    const res = this.db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint);
    return Number(res.changes) > 0;
  }

  deletePushSubscription(id: string): boolean {
    const res = this.db.run('DELETE FROM push_subscriptions WHERE id = ?', id);
    return Number(res.changes) > 0;
  }
}
