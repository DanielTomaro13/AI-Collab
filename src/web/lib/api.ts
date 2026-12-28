import type {
  AttachmentInput,
  CouncilConfig,
  MessageRecord,
  PlanCheck,
  PlanDecision,
  ProfileRecord,
  ProviderHealth,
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
import type { ApiErrorEnvelope } from '../../shared/errors.js';
import type { UsageOverview } from '../../shared/usage.js';
import type { TeamQuestion, WorkShare, WorkloadDays, WorkloadOverview } from '../../shared/workload.js';

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly actionHint?: string;
  readonly resetsAtMs?: number;
  readonly activeRunId?: string;

  constructor(opts: {
    code: string;
    message: string;
    status: number;
    retryable?: boolean;
    actionHint?: string;
    resetsAtMs?: number;
    activeRunId?: string;
  }) {
    super(opts.message);
    this.name = 'ApiClientError';
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.actionHint = opts.actionHint;
    this.resetsAtMs = opts.resetsAtMs;
    this.activeRunId = opts.activeRunId;
  }
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

async function apiFetch<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('Accept', 'application/json');

  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiClientError({
      code: 'NETWORK_ERROR',
      message: 'Could not reach your Mac. Check the connection, then try again.',
      status: 0,
      retryable: true,
    });
  }

  if (res.status === 204) {
    return undefined as unknown as T;
  }

  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const body = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');

  if (!res.ok) {
    const env = (body && typeof body === 'object' ? body : null) as
      | (Partial<ApiErrorEnvelope> & { activeRunId?: string; message?: string })
      | null;
    const errObj = env?.error;
    throw new ApiClientError({
      code: errObj?.code ?? `HTTP_${res.status}`,
      message: errObj?.message ?? env?.message ?? `Request failed (${res.status})`,
      status: res.status,
      retryable: errObj?.retryable ?? res.status >= 500,
      actionHint: errObj?.actionHint,
      resetsAtMs: errObj?.resetsAtMs,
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

export interface AuthStatusResponse {
  authenticated: boolean;
  /** True when the UI is serving IndexedDB snapshots because the live API is unreachable. */
  offlineCache?: boolean;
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
}

export interface AutomationTokenItem {
  id: string;
  label: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface ThreadDetailResponse {
  thread: ThreadRecord;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems?: WorkItemRecord[];
  teamQuestions?: TeamQuestion[];
  latestSeq: number;
  /** A team plan that waits for the owner's answer. */
  planWaiting?: { runId: string; deadlineMs: number; participants?: ProviderId[] } | null;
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
}

export interface StartRunResponse {
  run: RunRecord;
  promptMessage: MessageRecord;
  deduplicated?: boolean;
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
  planCheck?: PlanCheck;
}

function toAccessOverview(res: Partial<AccessOverview>): AccessOverview {
  return { agents: res.agents ?? [], projects: res.projects ?? [] };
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
    const res = await apiFetch<{ providers: ProviderHealth[] } | ProviderHealth[]>(
      '/api/providers/health'
    );
    return Array.isArray(res) ? res : res.providers ?? [];
  },

  async resetProvider(provider: ProviderId): Promise<ProviderHealth> {
    const res = await apiFetch<{ health: ProviderHealth }>(`/api/providers/${provider}/reset`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return res.health;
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
    const res = await apiFetch<Partial<UsageOverview>>(`/api/usage${refresh ? '?refresh=1' : ''}`);
    return { providers: res.providers ?? [] };
  },

  // Who does what
  getWorkload(scope: { days: WorkloadDays } | { threadId: string }): Promise<WorkloadOverview> {
    const query =
      'days' in scope ? `days=${scope.days}` : `threadId=${encodeURIComponent(scope.threadId)}`;
    return apiFetch(`/api/workload?${query}`);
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
    return apiFetch('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
  },

  // Threads
  async listThreads(filter?: 'all' | 'active' | 'unread'): Promise<ThreadSummary[]> {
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
  } & ThreadChoiceInput): Promise<ThreadRecord> {
    const res = await apiFetch<{ thread: ThreadRecord } | ThreadRecord>('/api/threads', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'thread' in res ? res.thread : res;
  },

  getThread(threadId: string): Promise<ThreadDetailResponse> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}`);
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

  deleteThread(threadId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/threads/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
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

  async exportThreadMarkdown(threadId: string): Promise<string> {
    const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/export`, {
      credentials: 'same-origin',
      headers: { Accept: 'text/markdown, text/plain, application/json' },
    });
    if (!res.ok) {
      throw new ApiClientError({
        code: `HTTP_${res.status}`,
        message: 'Failed to export thread Markdown.',
        status: res.status,
      });
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const data = (await res.json()) as { markdown?: string };
      return data.markdown ?? '';
    }
    return res.text();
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
    });
  },

  stopRun(runId: string, agentId?: ProviderId): Promise<{ ok: boolean; cancelled?: boolean }> {
    return apiFetch(`/api/runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
      body: JSON.stringify(agentId ? { agentId } : {}),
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
  ): Promise<{ ok: boolean; resolvedOptionId?: string; run?: RunRecord }> {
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
    patch: { name?: string; contentMd?: string }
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

export class ThreadEventStream {
  private readonly threadId: string;
  private lastSeq: number;
  private lastEventAt = Date.now();
  private source: EventSource | null = null;
  private closed = false;
  private reconnectTimer: number | null = null;
  private stalenessTimer: number | null = null;
  private retryDelayMs = 1000;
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

  public updateSeq(seq: number): void {
    if (seq > this.lastSeq) {
      this.lastSeq = seq;
    }
  }

  public getLastSeq(): number {
    return this.lastSeq;
  }

  public close(): void {
    this.closed = true;
    this.unbindLifecycle();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.stalenessTimer !== null) {
      window.clearInterval(this.stalenessTimer);
      this.stalenessTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }

  private setState(next: ConnectionState): void {
    if (this.state !== next) {
      this.state = next;
      this.opts.onStateChange(next);
    }
  }

  private connect(): void {
    if (this.closed) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setState('offline');
      return;
    }

    if (this.source) {
      this.source.close();
      this.source = null;
    }

    this.setState('reconnecting');
    const url = `/api/threads/${encodeURIComponent(this.threadId)}/events?afterSeq=${this.lastSeq}`;
    const es = new EventSource(url, { withCredentials: true });
    this.source = es;

    es.onopen = () => {
      if (this.closed || this.source !== es) return;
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

    es.onerror = () => {
      if (this.closed || this.source !== es) return;
      es.close();
      this.source = null;
      void this.handleDisconnect();
    };
  }

  private async handleDisconnect(): Promise<void> {
    if (this.closed) return;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setState('offline');
      return;
    }

    this.setState('reconnecting');

    // Probe /api/health to distinguish Mac unreachable vs transient SSE drop
    try {
      const controller = new AbortController();
      const t = window.setTimeout(() => controller.abort(), 4500);
      const res = await fetch('/api/health', {
        signal: controller.signal,
        credentials: 'same-origin',
        cache: 'no-store',
      });
      window.clearTimeout(t);
      if (!res.ok) {
        this.setState('unreachable');
      }
    } catch {
      this.setState(navigator.onLine === false ? 'offline' : 'unreachable');
    }

    if (this.closed) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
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

    if (navigator.onLine === false) {
      this.setState('offline');
      return;
    }

    const isStale = Date.now() - this.lastEventAt > VISIBILITY_STALE_MS;
    const isDisconnected = !this.source || this.source.readyState !== EventSource.OPEN;

    if (isDisconnected || isStale) {
      this.retryDelayMs = 1000;
      this.connect();
    }
  };

  private handleOffline = (): void => {
    if (this.closed) return;
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.setState('offline');
  };

  private startStalenessMonitor(): void {
    this.stalenessTimer = window.setInterval(() => {
      if (this.closed || document.visibilityState === 'hidden') return;
      if (navigator.onLine === false) {
        this.setState('offline');
        return;
      }
      if (this.state === 'connected' && Date.now() - this.lastEventAt > STALE_THRESHOLD_MS) {
        this.connect();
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
