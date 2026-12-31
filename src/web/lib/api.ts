import type {
  AttachmentInfo,
  AttachmentInput,
  CouncilConfig,
  DecisionOption,
  MessageRecord,
  PlanCheck,
  PlanDecision,
  ProfileRecord,
  ProviderHealth,
  LinkedId,
  ProviderId,
  QualityTier,
  RelayStepConfig,
  RoutingPolicy,
  RunMode,
  RunRecord,
  RunRoundRecord,
  ThreadRecord,
  ThreadSSEEvent,
  ThreadSummary,
  TransportMode,
  WorkItemRecord,
} from '../../shared/types.js';
import type { AccessLimitPatch, AccessOverview } from '../../shared/access.js';
import { linkedHealth, type AnswerStage, type LinkedView, type ProvidersAnswer } from '../../shared/linked.js';
import type { ChangeRows, ChangeSet, FileProblem, FileRef, LookAtChange } from '../../shared/changes.js';
import type { AnswerResult, ConnectionCode, TaskYes } from '../../shared/connections.js';
import type { GivenFile, MachineCode, MachineNews, ProjectChoice } from '../../shared/machines.js';
import type { AccountProblem, ApiErrorEnvelope } from '../../shared/errors.js';
import type { LibraryChoice } from '../../shared/library.js';
import type { LibraryCode } from '../../shared/library-words.js';
import type { MemoryLine } from '../../shared/memory.js';
import type { SavedTeam, TeamSettings, ThreadTeam } from '../../shared/saved-teams.js';
import type { SearchAnswer } from '../../shared/search.js';
import type { UsageOverview } from '../../shared/usage.js';
import type { MessageForLater, QueueMessage, WaitingMessage } from '../../shared/waiting.js';
import type { ActiveStep, AgentJob, AgentWork, TeamQuestion, WorkShare, WorkloadDays, WorkloadOverview } from '../../shared/workload.js';
import type { ConversationExtras } from './conversation-extras.js';
import { readProviders } from './linked.js';

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly actionHint?: string;
  readonly resetsAtMs?: number;
  readonly activeRunId?: string;
  /** Files of a set of changes that are in the way, each with the reason. */
  readonly files?: FileProblem[];
  readonly reason?: AccountProblem;
  /** What is wrong with something from the library. */
  readonly problem?: LibraryCode | ConnectionCode | MachineCode;
  /** What became of an answer to an agent's question. */
  readonly result?: AnswerResult;
  /** With the problem `needs_yes`: what the owner has to say yes to. */
  readonly needsYes?: TaskYes;
  /** With the code `AI_ASK_FIRST`: whom Auto would ask now for money. */
  readonly companies?: LinkedId[];
  /** The newest version of a remembered line that another device changed in the meantime. */
  readonly line?: MemoryLine;

  constructor(opts: {
    code: string;
    message: string;
    status: number;
    retryable?: boolean;
    actionHint?: string;
    resetsAtMs?: number;
    activeRunId?: string;
    files?: FileProblem[];
    reason?: AccountProblem;
    problem?: LibraryCode | ConnectionCode | MachineCode;
    result?: AnswerResult;
    needsYes?: TaskYes;
    companies?: LinkedId[];
    line?: MemoryLine;
  }) {
    super(opts.message);
    this.name = 'ApiClientError';
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.actionHint = opts.actionHint;
    this.resetsAtMs = opts.resetsAtMs;
    this.activeRunId = opts.activeRunId;
    this.files = opts.files;
    this.reason = opts.reason;
    this.problem = opts.problem;
    this.result = opts.result;
    this.needsYes = opts.needsYes;
    this.companies = opts.companies;
    this.line = opts.line;
  }
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

/** A sleeping Mac does not refuse a request, it just never answers. */
const READ_TIMEOUT_MS = 8_000;
const CHANGE_TIMEOUT_MS = 30_000;
/** For requests that ask the programs on the Mac before they answer, or that have a lot to do there. */
const SLOW_TIMEOUT_MS = 60_000;

let authLostListener: (() => void) | null = null;

/** Called when the Mac no longer lets this device in: it was signed out there, its time was up, or its account changed. */
export function onAuthLost(listener: () => void): () => void {
  authLostListener = listener;
  return () => {
    if (authLostListener === listener) authLostListener = null;
  };
}

function unreachable(): ApiClientError {
  return new ApiClientError({
    code: 'NETWORK_ERROR',
    message: 'Could not reach your Mac. Check the connection, then try again.',
    status: 0,
    retryable: true,
  });
}

export async function apiFetch<T>(
  path: string,
  { timeoutMs, ...init }: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('Accept', 'application/json');

  const isRead = (init.method ?? 'GET') === 'GET';
  const controller = new AbortController();
  const waitUpTo = (ms: number) => window.setTimeout(() => controller.abort(), ms);
  let timer = waitUpTo(timeoutMs ?? (isRead ? READ_TIMEOUT_MS : CHANGE_TIMEOUT_MS));

  let res: Response;
  let isJson = false;
  let body: unknown;
  try {
    res = await fetch(path, {
      ...init,
      headers,
      credentials: 'same-origin',
      signal: controller.signal,
    });
    // The Mac has answered. What follows can be long on a slow connection.
    window.clearTimeout(timer);
    timer = waitUpTo(SLOW_TIMEOUT_MS);
    isJson = (res.headers.get('content-type') || '').includes('application/json');
    body = res.status === 204 ? undefined : isJson ? await res.json() : await res.text();
  } catch {
    throw unreachable();
  } finally {
    window.clearTimeout(timer);
  }

  // Tailscale answers in place of the app when the app is not running.
  if (res.status >= 502 && res.status <= 504 && !isJson) throw unreachable();

  if (res.status === 401 && !path.startsWith('/api/auth/')) authLostListener?.();

  if (!res.ok) {
    const env = (body && typeof body === 'object' ? body : null) as
      | (Partial<ApiErrorEnvelope> & { activeRunId?: string; message?: string; result?: AnswerResult; needsYes?: TaskYes })
      | null;
    const errObj = env?.error;
    // The account of this device is not let in any more, for example after it was changed in Tailscale.
    if (errObj?.reason && !path.startsWith('/api/auth/')) authLostListener?.();
    throw new ApiClientError({
      code: errObj?.code ?? `HTTP_${res.status}`,
      message: errObj?.message ?? env?.message ?? `Request failed (${res.status})`,
      status: res.status,
      retryable: errObj?.retryable ?? res.status >= 500,
      actionHint: errObj?.actionHint,
      resetsAtMs: errObj?.resetsAtMs,
      files: errObj?.files,
      reason: errObj?.reason,
      problem: errObj?.problem,
      result: env?.result,
      needsYes: env?.needsYes,
      companies: errObj?.companies,
      line: errObj?.line,
      activeRunId:
        env?.activeRunId ??
        (errObj && 'activeRunId' in errObj
          ? String((errObj as Record<string, unknown>).activeRunId)
          : undefined),
    });
  }

  return body as T;
}

// ============================================================================
// Response Types
// ============================================================================

export interface ResolveDecisionResponse {
  ok: boolean;
  action: DecisionOption['action'];
  message: MessageRecord;
  run?: RunRecord;
  /** Only when the choice changed the Room Brief: what it says now, and what it said before. */
  briefMd?: string;
  previousBriefMd?: string;
}

/** Why a device that was signed in is not any more: it was removed, or its time was up. */
export type AccessEnded = 'revoked' | 'expired' | null;

export interface AuthStatusResponse {
  authenticated: boolean;
  accessEnded?: AccessEnded;
  /** True when the UI is serving IndexedDB snapshots because the live API is unreachable. */
  offlineCache?: boolean;
  /** True when the Mac does not answer and nothing is saved here, so nobody knows who this is. */
  noAnswer?: boolean;
  devNoAuth?: boolean;
  tailscaleUser?: string | null;
  sessionId?: string | null;
  deviceLabel?: string | null;
  tailscaleOrigin?: string | null;
}

export interface PairingOfferResponse {
  qrUrl: string;
  pin: string;
  expiresAt: number;
}

export interface SessionItem {
  id: string;
  deviceLabel: string;
  tailscaleLogin: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  current?: boolean;
  /** Scheduled tasks that were switched on there. They pause when it is signed out. */
  tasks?: number;
}

export interface AutomationTokenItem {
  id: string;
  label: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface ThreadDetailResponse extends Partial<ConversationExtras> {
  thread: ThreadRecord;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  /** The pictures and text files the owner sent, without their content. */
  attachments?: AttachmentInfo[];
  workItems?: WorkItemRecord[];
  teamQuestions?: TeamQuestion[];
  latestSeq: number;
  /** A team plan that waits for the owner's answer, with no deadline once the owner is busy with it. */
  planWaiting?: { runId: string; deadlineMs: number | null; participants?: ProviderId[] } | null;
  /** The message that the owner left here for later. */
  waiting?: WaitingMessage | null;
  /** Changes to files that agents suggest, without the texts of the files. */
  changeSets?: ChangeSet[];
  /** What linked AIs do before the first word of an answer, by message. */
  stages?: Record<string, AnswerStage>;
  /** Only where the conversation ever had a workspace. */
  machine?: MachineNews;
  givenFiles?: GivenFile[];
}

export interface StartRunInput {
  prompt: string;
  selectedAgents?: ProviderId[];
  mode?: RunMode;
  quality?: QualityTier;
  routing?: RoutingPolicy;
  councilConfig?: Partial<CouncilConfig>;
  relayConfig?: RelayStepConfig[];
  attachments?: AttachmentInput[];
  /** Ids of skills for this message only. */
  skills?: string[];
  /** Companies that the screen named, so that Auto asks no other one. */
  shownCompanies?: LinkedId[];
  /** Ids of files that are on the Mac already and go into the workspace with this message. */
  givenFiles?: string[];
}

export interface StartRunResponse {
  run: RunRecord;
  promptMessage: MessageRecord;
  deduplicated?: boolean;
  /** What the owner should know about this message, also sent as `run.notice` events. */
  notices?: string[];
}

export interface InterjectResponse {
  ok: boolean;
  appliedTo: 'round2' | 'synthesis' | 'next_round' | 'queued';
  message?: MessageRecord;
}

/** What a conversation may use and whether the owner checks a team's plan first. */
interface ThreadChoiceInput {
  webAccess?: boolean;
  workspaceId?: string | null;
  changeFiles?: boolean;
  planCheck?: PlanCheck;
  /** The saved team that was chosen, or null to go on without one. */
  team?: ThreadTeam | null;
}

// The Mac keeps linked AIs in lists of their own, because older apps know only the four. Here everybody is in one list.

function toAccessOverview({ agents = [], linked = [], projects = [] }: Partial<AccessOverview>): AccessOverview {
  return { agents: [...agents, ...linked], projects };
}

const toUsageOverview = ({ providers = [], linked = [] }: Partial<UsageOverview>): UsageOverview => ({
  providers: [...providers, ...linked],
});

const STEP_STATES: ActiveStep['state'][] = ['working', 'queued', 'waiting'];

/** Linked AIs bring along how much they should do. */
type WorkloadAnswer = Omit<WorkloadOverview, 'linked'> & { linked?: Array<AgentWork & { share?: WorkShare }> };

function toWorkloadOverview({ linked = [], ...overview }: WorkloadAnswer): WorkloadOverview {
  const inTurn = (steps: ActiveStep[]) =>
    steps.sort((a, b) => STEP_STATES.indexOf(a.state) - STEP_STATES.indexOf(b.state));
  return {
    ...overview,
    agents: [...overview.agents, ...linked],
    shares: { ...overview.shares, ...Object.fromEntries(linked.map(({ agentId, share = 'normal' }) => [agentId, share])) },
    now: overview.now.map(({ linkedSteps, ...run }) =>
      linkedSteps ? { ...run, steps: inTurn([...run.steps, ...linkedSteps]) } : run
    ),
  };
}

// ============================================================================
// REST API Helpers
// ============================================================================

export const api = {
  // Health
  getServerHealth(): Promise<{ status: string }> {
    return apiFetch('/api/health');
  },

  async getProvidersHealth(): Promise<ProviderHealth[]> {
    const res = await apiFetch<ProvidersAnswer | ProviderHealth[]>('/api/providers/health');
    return Array.isArray(res) ? res : readProviders(res);
  },

  async resetProvider(provider: ProviderId): Promise<ProviderHealth> {
    const path = `/api/providers/${encodeURIComponent(provider)}/reset`;
    const res = await apiFetch<{ health: ProviderHealth } | { linked: LinkedView }>(path, {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: SLOW_TIMEOUT_MS,
    });
    return 'linked' in res ? linkedHealth(res.linked) : res.health;
  },

  /** Everything else about a linked AI can only be changed on the Mac. */
  async setLinkedOn(id: LinkedId, isOn: boolean): Promise<LinkedView> {
    const res = await apiFetch<{ linked: LinkedView }>(`/api/linked/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ isOn }),
    });
    return res.linked;
  },

  // Access and usage
  async getAccess(): Promise<AccessOverview> {
    return toAccessOverview(await apiFetch<Partial<AccessOverview>>('/api/access'));
  },

  async setAccessLimit(provider: ProviderId, patch: AccessLimitPatch): Promise<AccessOverview> {
    return toAccessOverview(
      await apiFetch<Partial<AccessOverview>>(`/api/access/${provider}`, {
        method: 'PUT',
        body: JSON.stringify(patch),
      })
    );
  },

  /** `refresh` asks the providers' own programs, which can take a few seconds. */
  async getUsage(refresh = false): Promise<UsageOverview> {
    const res = await apiFetch<Partial<UsageOverview>>(
      `/api/usage${refresh ? '?refresh=1' : ''}`,
      refresh ? { timeoutMs: SLOW_TIMEOUT_MS } : {}
    );
    return toUsageOverview(res);
  },

  // Who does what
  async getWorkload(scope: { days: WorkloadDays } | { threadId: string }): Promise<WorkloadOverview> {
    const query =
      'days' in scope ? `days=${scope.days}` : `threadId=${encodeURIComponent(scope.threadId)}`;
    return toWorkloadOverview(await apiFetch<WorkloadAnswer>(`/api/workload?${query}`));
  },

  /** What one AI did lately, newest first. */
  async getAgentJobs(agent: ProviderId, limit: 5 | 20): Promise<AgentJob[]> {
    return (await apiFetch<{ jobs: AgentJob[] }>(`/api/workload/jobs?${new URLSearchParams({ agent, limit: String(limit) })}`)).jobs;
  },

  async setWorkShare(provider: ProviderId, share: WorkShare): Promise<WorkloadOverview['shares']> {
    const res = await apiFetch<Pick<WorkloadOverview, 'shares'>>(`/api/workload/share/${provider}`, {
      method: 'PUT',
      body: JSON.stringify({ share }),
    });
    return res.shares;
  },

  /** Hands a part of a team plan to another agent. The events of the run show what happens then. */
  assignWork(runId: string, workItemId: string, owner: ProviderId): Promise<{ ok: boolean }> {
    return apiFetch(
      `/api/runs/${encodeURIComponent(runId)}/work-items/${encodeURIComponent(workItemId)}/assign`,
      { method: 'POST', body: JSON.stringify({ owner }) }
    );
  },

  // Auth & Pairing
  getAuthStatus(): Promise<AuthStatusResponse> {
    return apiFetch('/api/auth/status');
  },

  pairWithToken(token: string, deviceLabel?: string): Promise<{ ok: boolean }> {
    return apiFetch('/api/auth/pair', {
      method: 'POST',
      body: JSON.stringify({ token, deviceLabel }),
    });
  },

  pairWithPin(pin: string, deviceLabel?: string): Promise<{ ok: boolean }> {
    return apiFetch('/api/auth/pair', {
      method: 'POST',
      body: JSON.stringify({ pin, deviceLabel }),
    });
  },

  createPairingOffer(): Promise<PairingOfferResponse> {
    return apiFetch('/api/auth/pair/create', { method: 'POST', body: JSON.stringify({}) });
  },

  async listSessions(): Promise<SessionItem[]> {
    const res = await apiFetch<{ sessions: SessionItem[] } | SessionItem[]>('/api/auth/sessions');
    return Array.isArray(res) ? res : res.sessions ?? [];
  },

  revokeSession(sessionId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  },

  revokeAllSessions(): Promise<{ ok: boolean }> {
    return apiFetch('/api/auth/sessions', { method: 'DELETE' });
  },

  logout(): Promise<{ ok: boolean }> {
    // Nothing else is shown meanwhile, so it is given up as soon as a question would be.
    return apiFetch('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: READ_TIMEOUT_MS,
    });
  },

  // Threads
  async listThreads(filter?: 'all' | 'active' | 'unread' | 'archived'): Promise<ThreadSummary[]> {
    const qs = filter && filter !== 'all' ? `?filter=${encodeURIComponent(filter)}` : '';
    const res = await apiFetch<{ threads: ThreadSummary[] } | ThreadSummary[]>(`/api/threads${qs}`);
    return Array.isArray(res) ? res : res.threads ?? [];
  },

  async createThread(input: {
    title?: string;
    defaultAgents?: ProviderId[];
    defaultMode?: RunMode;
    defaultQuality?: QualityTier;
    councilConfig?: Partial<CouncilConfig>;
    relayConfig?: RelayStepConfig[];
    profileId?: string | null;
    useUserProfile?: boolean;
    /** Ids of connections that this device was just allowed to begin with. */
    connections?: string[];
    /** With a workspace from the start. */
    machine?: { knowsYou?: boolean; project?: ProjectChoice };
  } & ThreadChoiceInput & LibraryChoice): Promise<ThreadRecord> {
    const res = await apiFetch<{ thread: ThreadRecord } | ThreadRecord>('/api/threads', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'thread' in res ? res.thread : res;
  },

  getThread(threadId: string): Promise<ThreadDetailResponse> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}`);
  },

  /** What the agents got of a text file. Pictures are loaded by their address instead. */
  getAttachmentText(attachmentId: string): Promise<string> {
    return apiFetch(`/api/attachments/${encodeURIComponent(attachmentId)}`);
  },

  async updateThread(
    threadId: string,
    patch: {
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
    } & ThreadChoiceInput
  ): Promise<ThreadRecord> {
    const res = await apiFetch<{ thread: ThreadRecord } | ThreadRecord>(
      `/api/threads/${encodeURIComponent(threadId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    );
    return 'thread' in res ? res.thread : res;
  },

  /** `keepalive` lets the request finish while the page is being closed. */
  deleteThread(threadId: string, keepalive = false): Promise<{ ok: boolean }> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: 'DELETE',
      keepalive,
      timeoutMs: SLOW_TIMEOUT_MS,
    });
  },

  markThreadRead(threadId: string, lastReadSeq: number): Promise<{ ok: boolean }> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/read`, {
      method: 'POST',
      body: JSON.stringify({ lastReadSeq }),
    });
  },

  updateBrief(threadId: string, briefMd: string): Promise<{ thread: ThreadRecord }> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/brief`, {
      method: 'PUT',
      body: JSON.stringify({ briefMd }),
    });
  },

  /** The words in titles, questions and answers. With `threadId`, all places in one conversation. */
  search(query: string, threadId?: string): Promise<SearchAnswer> {
    const params = new URLSearchParams({ q: query, ...(threadId ? { threadId } : {}) });
    return apiFetch(`/api/search?${params}`);
  },

  exportThreadMarkdown(threadId: string): Promise<string> {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return apiFetch(
      `/api/threads/${encodeURIComponent(threadId)}/export?${new URLSearchParams({ timeZone })}`
    );
  },

  // Runs
  startRun(
    threadId: string,
    input: StartRunInput,
    idempotencyKey = generateIdempotencyKey()
  ): Promise<StartRunResponse> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/runs`, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(input),
      // Pictures take their time on a phone connection.
      ...(input.attachments?.length ? { timeoutMs: SLOW_TIMEOUT_MS } : {}),
    });
  },

  /** Stops a run, or with an agent only what that agent writes: the given message or its latest. */
  stopRun(
    runId: string,
    agentId?: ProviderId,
    messageId?: string | null
  ): Promise<{ ok: boolean; cancelled?: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
      body: JSON.stringify(agentId ? { agentId, ...(messageId ? { messageId } : {}) } : {}),
    });
  },

  interjectRun(runId: string, content: string): Promise<InterjectResponse> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/interject`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    });
  },

  decidePlan(runId: string, decision: PlanDecision): Promise<{ ok: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/plan`, {
      method: 'POST',
      body: JSON.stringify(decision),
    });
  },

  /** The team no longer starts by itself. */
  holdPlan(runId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/plan/hold`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  proceedRun(runId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/proceed`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  addCouncilRound(runId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/round`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  synthesizeRun(runId: string, moderator?: ProviderId): Promise<{ ok: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/synthesize`, {
      method: 'POST',
      body: JSON.stringify(moderator ? { moderator } : {}),
    });
  },

  promoteToCouncil(
    runId: string,
    opts?: { councilConfig?: Partial<CouncilConfig> }
  ): Promise<{ run?: RunRecord; ok?: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/promote`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    });
  },

  addAgentToRun(runId: string, agentId: ProviderId): Promise<{ ok: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/add-agent`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    });
  },

  resumeRelay(runId: string, action: 'retry' | 'skip'): Promise<{ ok: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/relay-resume`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  },

  /** Tries a run again that ended early, or asks its question only of `agentId`. `withoutProject`: without the one in the workspace. */
  askAgain(runId: string, agentId?: ProviderId, withoutProject = false): Promise<{ run: RunRecord }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/again`, {
      method: 'POST',
      body: JSON.stringify({ agentId, ...(withoutProject ? { withoutProject } : {}) }),
    });
  },

  /** Asked again after `workflow.updated` and `schedule.updated`. */
  getExtras(threadId: string): Promise<ConversationExtras> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/extras`);
  },

  getWaiting(threadId: string): Promise<{ waiting: WaitingMessage | null }> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/waiting`);
  },

  /** Leaves a message for later. `waiting` is null when it was sent already. */
  leaveForLater(threadId: string, message: QueueMessage): Promise<{ waiting: WaitingMessage | null }> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/waiting`, {
      method: 'POST',
      body: JSON.stringify(message),
    });
  },

  /** Takes the waiting message away and returns all of it. */
  takeWaiting(threadId: string, waitingId: string): Promise<{ message: MessageForLater }> {
    return apiFetch(
      `/api/threads/${encodeURIComponent(threadId)}/waiting/${encodeURIComponent(waitingId)}`,
      { method: 'DELETE' }
    );
  },

  // Changes to files
  getChanges(threadId: string): Promise<{ changeSets: ChangeSet[] }> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/changes`);
  },

  /** One page of what is old and what is new in a file. It is never stored on this device. */
  getChangeRows(setId: string, path: string, from: number): Promise<ChangeRows> {
    const query = new URLSearchParams({ path, from: String(from) });
    return apiFetch(`/api/changes/${encodeURIComponent(setId)}/file?${query}`, { cache: 'no-store' });
  },

  lookAtChange(setId: string, look: LookAtChange): Promise<{ changeSet: ChangeSet }> {
    return apiFetch(`/api/changes/${encodeURIComponent(setId)}/file`, {
      method: 'POST',
      body: JSON.stringify(look),
    });
  },

  /** Writes exactly these versions to the folder on the Mac, or none of them. */
  applyChanges(setId: string, files: FileRef[]): Promise<{ changeSets: ChangeSet[] }> {
    return apiFetch(`/api/changes/${encodeURIComponent(setId)}/apply`, {
      method: 'POST',
      body: JSON.stringify({ files }),
      timeoutMs: SLOW_TIMEOUT_MS,
    });
  },

  undoChanges(setId: string): Promise<{ changeSets: ChangeSet[] }> {
    return apiFetch(`/api/changes/${encodeURIComponent(setId)}/undo`, {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: SLOW_TIMEOUT_MS,
    });
  },

  /** Tries again to end what a stop of the Mac interrupted. */
  recoverChanges(setId: string): Promise<{ changeSets: ChangeSet[] }> {
    return apiFetch(`/api/changes/${encodeURIComponent(setId)}/recover`, {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: SLOW_TIMEOUT_MS,
    });
  },

  discardChanges(setId: string): Promise<{ changeSets: ChangeSet[] }> {
    return apiFetch(`/api/changes/${encodeURIComponent(setId)}`, { method: 'DELETE' });
  },

  escalateToTeam(runId: string): Promise<{ ok: boolean; run: RunRecord }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/escalate`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  // Messages & Decisions
  retryMessage(
    messageId: string,
    opts?: { transportOverride?: TransportMode }
  ): Promise<{ ok: boolean; message?: MessageRecord }> {
    return apiFetch(`/api/messages/${encodeURIComponent(messageId)}/retry`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    });
  },

  starMessage(messageId: string, starred: boolean): Promise<{ ok: boolean }> {
    return apiFetch(`/api/messages/${encodeURIComponent(messageId)}/star`, {
      method: 'POST',
      body: JSON.stringify({ starred }),
    });
  },

  resolveDecision(
    messageId: string,
    optionId: string
  ): Promise<ResolveDecisionResponse> {
    return apiFetch(`/api/decisions/${encodeURIComponent(messageId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ optionId }),
    });
  },

  // Profiles
  async listProfiles(): Promise<ProfileRecord[]> {
    const res = await apiFetch<{ profiles: ProfileRecord[] } | ProfileRecord[]>('/api/profiles');
    return Array.isArray(res) ? res : res.profiles ?? [];
  },

  async createProfile(input: {
    name: string;
    kind: 'user_default' | 'project';
    contentMd: string;
  }): Promise<ProfileRecord> {
    const res = await apiFetch<{ profile: ProfileRecord } | ProfileRecord>('/api/profiles', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'profile' in res ? res.profile : res;
  },

  async updateProfile(
    profileId: string,
    patch: { name?: string; contentMd?: string; basedOn?: number }
  ): Promise<ProfileRecord> {
    const res = await apiFetch<{ profile: ProfileRecord } | ProfileRecord>(
      `/api/profiles/${encodeURIComponent(profileId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    );
    return 'profile' in res ? res.profile : res;
  },

  deleteProfile(profileId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/profiles/${encodeURIComponent(profileId)}`, {
      method: 'DELETE',
    });
  },

  // Saved teams
  async listTeams(): Promise<SavedTeam[]> {
    return (await apiFetch<{ teams?: SavedTeam[] }>('/api/teams')).teams ?? [];
  },

  /** `basedOn` is the `updatedAt` of the version that was changed; without it the team is new. */
  async saveTeam(id: string, team: TeamSettings, basedOn?: number): Promise<SavedTeam> {
    const res = await apiFetch<{ team: SavedTeam }>(`/api/teams/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ team, basedOn }),
    });
    return res.team;
  },

  deleteTeam(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/teams/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  // Web Push
  getPushVapidKey(): Promise<{ publicKey: string | null; enabled: boolean }> {
    return apiFetch('/api/push/vapid-key');
  },

  subscribePush(subscription: PushSubscriptionJSON): Promise<{ ok: boolean }> {
    return apiFetch('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription }),
    });
  },

  unsubscribePush(endpoint: string): Promise<{ ok: boolean }> {
    return apiFetch('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    });
  },

  sendTestPush(): Promise<{ ok: boolean }> {
    return apiFetch('/api/push/test', { method: 'POST', body: JSON.stringify({}) });
  },

  // Scoped Automation Tokens (iOS Shortcuts)
  async listTokens(): Promise<AutomationTokenItem[]> {
    const res = await apiFetch<{ tokens: AutomationTokenItem[] } | AutomationTokenItem[]>(
      '/api/tokens'
    );
    return Array.isArray(res) ? res : res.tokens ?? [];
  },

  createToken(
    label: string,
    scopes: string[] = ['shortcuts:ask']
  ): Promise<{ token: string; record: AutomationTokenItem }> {
    return apiFetch('/api/tokens', {
      method: 'POST',
      body: JSON.stringify({ label, scopes }),
    });
  },

  revokeToken(tokenId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/tokens/${encodeURIComponent(tokenId)}`, {
      method: 'DELETE',
    });
  },
};

// ============================================================================
// ThreadEventStream (SSE with Last-Event-ID + Mobile Wake-Up Reconnect)
// ============================================================================

export type ConnectionState = 'connected' | 'reconnecting' | 'offline' | 'unreachable';

export interface ThreadEventStreamOptions {
  threadId: string;
  /** Last seq already applied from the thread snapshot. Never start a post-snapshot stream at 0. */
  initialSeq: number;
  onEvent: (event: ThreadSSEEvent) => void;
  onSyncRequired: () => void;
  onStateChange: (state: ConnectionState) => void;
}

const STALE_THRESHOLD_MS = 35_000;
const VISIBILITY_STALE_MS = 20_000;
const CONNECT_TIMEOUT_MS = 8_000;
/** Longer than the pause between two heartbeats, for a relay that holds back an empty stream. */
const PATIENT_CONNECT_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 4_500;

const hasNoNetwork = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false;

/** What is behind a lost stream: a hiccup, a Mac that does not answer, or a device it signed out. */
async function probeServer(): Promise<'ok' | 'unreachable' | 'signed-out'> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const ask = (path: string) =>
    fetch(path, { signal: controller.signal, credentials: 'same-origin', cache: 'no-store' });
  try {
    if (!(await ask('/api/health')).ok) return 'unreachable';
    const auth = await ask('/api/auth/status');
    if (auth.status === 403) return 'signed-out';
    const status = auth.ok ? ((await auth.json()) as Partial<AuthStatusResponse>) : null;
    return status?.authenticated === false ? 'signed-out' : 'ok';
  } catch {
    return 'unreachable';
  } finally {
    window.clearTimeout(timer);
  }
}

/** A stream does not say why it cannot be opened. Without a clear answer the thread is still there. */
async function isThreadGone(threadId: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: 'HEAD',
      signal: controller.signal,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    return res.status === 404;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export class ThreadEventStream {
  private readonly threadId: string;
  private lastSeq: number;
  private lastEventAt = Date.now();
  private source: EventSource | null = null;
  private closed = false;
  private reconnectTimer: number | null = null;
  private connectTimer: number | null = null;
  private connectTimeoutMs = CONNECT_TIMEOUT_MS;
  private stalenessTimer: number | null = null;
  private retryDelayMs = 1000;
  private hadNoNetwork = false;
  private state: ConnectionState = 'reconnecting';
  private readonly opts: ThreadEventStreamOptions;

  constructor(opts: ThreadEventStreamOptions) {
    this.opts = opts;
    this.threadId = opts.threadId;
    this.lastSeq = opts.initialSeq;
    this.bindLifecycle();
    this.connect();
    this.startStalenessMonitor();
  }

  public close(): void {
    this.closed = true;
    this.unbindLifecycle();
    this.clearTimers();
    if (this.stalenessTimer !== null) {
      window.clearInterval(this.stalenessTimer);
      this.stalenessTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    if (this.connectTimer !== null) window.clearTimeout(this.connectTimer);
    this.reconnectTimer = null;
    this.connectTimer = null;
  }

  private setState(next: ConnectionState): void {
    if (this.state !== next) {
      this.state = next;
      this.opts.onStateChange(next);
    }
  }

  /** `isThere`: the Mac was reached a moment ago, although there is no network. */
  private connect(isThere = false): void {
    if (this.closed) return;
    this.clearTimers();
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    if (hasNoNetwork() && !isThere) {
      void this.lookWithoutNetwork();
      return;
    }
    this.hadNoNetwork = false;

    // A Mac that did not answer stays "not reachable" until it does. Every new try would
    // otherwise make the message on screen jump between the two.
    if (this.state !== 'unreachable') this.setState('reconnecting');
    const url = `/api/threads/${encodeURIComponent(this.threadId)}/events?afterSeq=${this.lastSeq}`;
    const es = new EventSource(url, { withCredentials: true });
    this.source = es;

    const drop = () => {
      if (this.closed || this.source !== es) return;
      es.close();
      this.source = null;
      void this.handleDisconnect();
    };

    // Safari can leave a request to a sleeping Mac open for minutes without an error.
    this.connectTimer = window.setTimeout(drop, this.connectTimeoutMs);

    es.onopen = () => {
      if (this.closed || this.source !== es) return;
      if (this.connectTimer !== null) window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.lastEventAt = Date.now();
      this.retryDelayMs = 1000;
      this.setState('connected');
    };

    const handleRawEvent = (ev: MessageEvent) => {
      if (this.closed || this.source !== es) return;
      this.lastEventAt = Date.now();
      if (!ev.data) return;

      try {
        const parsed = JSON.parse(String(ev.data)) as ThreadSSEEvent;
        if (parsed.type === 'sync_required') {
          this.opts.onSyncRequired();
          return;
        }
        if (typeof parsed.seq === 'number') {
          if (parsed.seq <= this.lastSeq) return;
          this.lastSeq = parsed.seq;
        }
        this.opts.onEvent(parsed);
      } catch {
        // Ignore non-JSON heartbeat or malformed frame
      }
    };

    es.onmessage = handleRawEvent;

    // Also listen for named SSE event types emitted by server
    const namedTypes: ThreadSSEEvent['type'][] = [
      'run.started',
      'run.routed',
      'run.notice',
      'run.degraded',
      'round.started',
      'round.completed',
      'message.started',
      'message.place',
      'message.stage',
      'message.thinking',
      'message.delta',
      'message.activity',
      'message.done',
      'steer.queued',
      'steer.applied',
      'decision.resolved',
      'brief.updated',
      'thread.updated',
      'provider.status',
      'usage.updated',
      'waiting.updated',
      'changes.updated',
      'tools.updated',
      'workflow.updated',
      'schedule.updated',
      'memory.updated',
      'machine.updated',
      'machine_step.updated',
      'run.paused',
      'run.completed',
      'run.interrupted',
      'team.plan',
      'team.plan.waiting',
      'team.plan.approved',
      'team.subtask.started',
      'team.subtask.done',
      'team.subtask.reassigned',
      'team.question',
      'team.review',
      'team.converged',
      'sync_required',
    ];
    for (const typeName of namedTypes) {
      es.addEventListener(typeName, handleRawEvent as EventListener);
    }

    // Named heartbeat if server emits event: heartbeat
    es.addEventListener('heartbeat', () => {
      this.lastEventAt = Date.now();
      if (this.state !== 'connected') this.setState('connected');
    });

    es.onerror = drop;
  }

  /** Without a network the Mac cannot be reached, unless this page is open on the Mac itself. */
  private async lookWithoutNetwork(): Promise<void> {
    const found = await probeServer();
    // What happens when it is back is decided there.
    if (this.closed || !hasNoNetwork()) return;
    if (found === 'signed-out') {
      this.close();
      authLostListener?.();
      return;
    }
    if (found === 'ok') {
      if (!this.source) this.connect(true);
      return;
    }
    this.source?.close();
    this.source = null;
    this.setState('offline');
  }

  private async handleDisconnect(): Promise<void> {
    if (this.closed) return;

    if (this.state !== 'unreachable' && !hasNoNetwork()) this.setState('reconnecting');

    const found = await probeServer();
    // Waking up may have opened a new stream in the meantime.
    if (this.closed || this.source) return;
    if (found === 'signed-out') {
      this.close();
      authLostListener?.();
      return;
    }
    if (found === 'unreachable') {
      this.setState(hasNoNetwork() ? 'offline' : 'unreachable');
    }
    if (found === 'ok' && (await isThreadGone(this.threadId))) {
      // Loading it again tells the page.
      if (!this.closed) this.opts.onSyncRequired();
      return;
    }
    if (this.closed || this.source) return;

    this.connectTimeoutMs = found === 'ok' ? PATIENT_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS;

    this.clearTimers();
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(12_000, Math.round(this.retryDelayMs * 1.6));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handleWakeUp = (): void => {
    if (this.closed) return;
    if (document.visibilityState === 'hidden') return;

    // A phone that changed its network keeps a stream in which nothing arrives any more.
    const isStale = this.hadNoNetwork || Date.now() - this.lastEventAt > VISIBILITY_STALE_MS;
    const isDisconnected = !this.source || this.source.readyState !== EventSource.OPEN;

    if (isDisconnected || isStale) {
      this.retryDelayMs = 1000;
      this.connect();
    }
  };

  private handleOffline = (): void => {
    if (this.closed) return;
    this.hadNoNetwork = true;
    void this.lookWithoutNetwork();
  };

  private startStalenessMonitor(): void {
    this.stalenessTimer = window.setInterval(() => {
      if (this.closed || document.visibilityState === 'hidden') return;
      if (this.state === 'connected' && Date.now() - this.lastEventAt > STALE_THRESHOLD_MS) {
        this.connect();
      } else if (this.state !== 'connected' && hasNoNetwork()) {
        void this.lookWithoutNetwork();
      }
    }, 10_000);
  }

  private bindLifecycle(): void {
    document.addEventListener('visibilitychange', this.handleWakeUp);
    window.addEventListener('pageshow', this.handleWakeUp);
    window.addEventListener('online', this.handleWakeUp);
    window.addEventListener('offline', this.handleOffline);
  }

  private unbindLifecycle(): void {
    document.removeEventListener('visibilitychange', this.handleWakeUp);
    window.removeEventListener('pageshow', this.handleWakeUp);
    window.removeEventListener('online', this.handleWakeUp);
    window.removeEventListener('offline', this.handleOffline);
  }
}
