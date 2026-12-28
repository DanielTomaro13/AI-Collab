import {
  PROVIDER_IDS,
  RouteDecisionSchema,
  TeamPlanSchema,
  TeamReviewSchema,
  type CouncilLens,
  type CritiqueVerdict,
  type MessageRecord,
  type ProviderHealth,
  type ProviderId,
  type RouteDecision,
  type RunMode,
  type RunRecord,
  type RunRoundRecord,
  type SynthesisVerdict,
  type TaskClass,
  type TeamPlan,
  type TeamReview,
  type WorkItemRecord,
} from '../../shared/types.js';

export interface AgentMeta {
  id: ProviderId;
  name: string;
  shortName: string;
  cliName: string;
  colorClass: string;
}

export const AGENT_META: Record<ProviderId, AgentMeta> = {
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'AGY',
    cliName: 'agy',
    colorClass: 'agent-antigravity',
  },
  claude: {
    id: 'claude',
    name: 'Claude',
    shortName: 'Claude',
    cliName: 'claude',
    colorClass: 'agent-claude',
  },
  grok: {
    id: 'grok',
    name: 'Grok',
    shortName: 'Grok',
    cliName: 'grok',
    colorClass: 'agent-grok',
  },
  codex: {
    id: 'codex',
    name: 'ChatGPT',
    shortName: 'GPT',
    cliName: 'codex',
    colorClass: 'agent-codex',
  },
};

export const COMPOSER_INTENTS = [
  'auto',
  'team',
  'single',
  'parallel',
  'council',
  'relay',
] as const;
export type ComposerIntent = (typeof COMPOSER_INTENTS)[number];

export const MODE_LABELS: Record<RunMode, { label: string; short: string; desc: string }> = {
  parallel: {
    label: 'Ask Selected',
    short: 'Parallel',
    desc: 'All toggled agents answer simultaneously',
  },
  council: {
    label: 'Work It Out',
    short: 'Council',
    desc: 'Isolated drafts → cross-critique → synthesized verdict',
  },
  relay: {
    label: 'Relay',
    short: 'Relay',
    desc: 'Sequential 1 → 2 → 3 handoff with custom roles',
  },
  collaborate: {
    label: 'Collaborate',
    short: 'Team',
    desc: 'Plan, specialist work, cross-review, and a converged answer',
  },
};

export const TASK_CLASS_LABELS: Record<TaskClass, string> = {
  coding: 'Coding task',
  reasoning: 'Reasoning task',
  research: 'Research task',
  current_events: 'Current events',
  creative: 'Creative task',
  multimodal: 'Image task',
  chat: 'Quick chat',
  other: 'General task',
};

export const COLLABORATE_PHASES = [
  'plan',
  'specialists',
  'review',
  'revision',
  'converge',
  'done',
] as const;
export type CollaborateUiPhase = (typeof COLLABORATE_PHASES)[number];

export const COLLABORATE_PHASE_LABELS: Record<CollaborateUiPhase, string> = {
  plan: 'Planning',
  specialists: 'Specialists working',
  review: 'Cross-review & patching',
  revision: 'Targeted revision',
  converge: 'Converging final answer',
  done: 'Team answer ready',
};

export const LENS_LABELS: Record<CouncilLens, { label: string; desc: string }> = {
  balanced: {
    label: 'Balanced Council',
    desc: 'Independent drafts, rigorous cross-critique, and balanced synthesis',
  },
  'red-team': {
    label: 'Red Team / Skeptic',
    desc: 'Stress-test assumptions, failure modes, and blind spots',
  },
  'architect-pragmatist': {
    label: 'Architect vs Pragmatist',
    desc: 'Balance long-term clean design against shipping pragmatism',
  },
  'fact-check': {
    label: 'Strict Fact-Check',
    desc: 'Challenge unsupported claims and flag uncertainty explicitly',
  },
};

export function formatRelativeTime(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 45) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d`;
  return new Date(tsMs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

export function formatTokens(input?: number | null, output?: number | null): string {
  const total = (input ?? 0) + (output ?? 0);
  if (total <= 0) return '';
  if (total < 1000) return `${total} tok`;
  return `${(total / 1000).toFixed(1)}k tok`;
}

export function formatCostUsd(cost?: number | null): string {
  if (cost == null || cost <= 0) return '';
  if (cost < 0.001) return '<$0.001';
  if (cost < 0.1) return `$${cost.toFixed(3)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatResetTime(resetsAtMs: number | null | undefined): string {
  if (!resetsAtMs) return '';
  const d = new Date(resetsAtMs);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function getTransportLabel(transport: string | null | undefined): string {
  switch (transport) {
    case 'cli-oneshot':
      return 'CLI';
    case 'acp-stdio':
      return 'ACP';
    case 'api':
      return 'API';
    case 'mock':
      return 'Mock';
    default:
      return '';
  }
}

export function isLoginExpired(health: ProviderHealth): boolean {
  return health.enabled && (health.authStatus === 'expired' || health.circuitState === 'open_auth');
}

export function getProviderChipBadge(health?: ProviderHealth): {
  statusClass: 'ready' | 'cooldown' | 'auth' | 'offline';
  badgeText: string | null;
} {
  if (!health) {
    return { statusClass: 'offline', badgeText: null };
  }
  if (!health.enabled) {
    return { statusClass: 'offline', badgeText: 'Off' };
  }
  if (isLoginExpired(health)) {
    return { statusClass: 'auth', badgeText: 'Auth' };
  }
  if (health.circuitState === 'open_quota') {
    const until = health.resetsAtMs ?? health.cooldownUntilMs;
    return {
      statusClass: 'cooldown',
      badgeText: until ? `Resets ${formatResetTime(until)}` : 'Capped',
    };
  }
  if (health.circuitState === 'open_infra') {
    return { statusClass: 'cooldown', badgeText: 'Cooldown' };
  }
  if (!health.ready) {
    return { statusClass: 'offline', badgeText: 'Unready' };
  }
  return { statusClass: 'ready', badgeText: null };
}

export function parseSynthesisVerdict(json: string | null | undefined): SynthesisVerdict | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<SynthesisVerdict>;
    if (
      parsed &&
      (parsed.consensus === 'unanimous' ||
        parsed.consensus === 'majority' ||
        parsed.consensus === 'split')
    ) {
      return parsed as SynthesisVerdict;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseCritiqueVerdict(json: string | null | undefined): CritiqueVerdict | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<CritiqueVerdict>;
    if (
      parsed &&
      (parsed.stance === 'kept' || parsed.stance === 'revised' || parsed.stance === 'merged')
    ) {
      return parsed as CritiqueVerdict;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseRouteDecision(value: unknown): RouteDecision | null {
  const parsed = RouteDecisionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readRunRouteDecision(run: RunRecord | null | undefined): RouteDecision | null {
  if (!run) return null;
  return parseRouteDecision(run.configSnapshot?.routing);
}

export function parseTeamPlan(json: string | null | undefined): TeamPlan | null {
  if (!json) return null;
  try {
    const parsed = TeamPlanSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function parseTeamReview(json: string | null | undefined): TeamReview | null {
  if (!json) return null;
  try {
    const parsed = TeamReviewSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function isComposerIntent(value: unknown): value is ComposerIntent {
  return typeof value === 'string' && (COMPOSER_INTENTS as readonly string[]).includes(value);
}

export function intentToRunMode(intent: ComposerIntent): RunMode {
  if (intent === 'team') return 'collaborate';
  if (intent === 'council' || intent === 'relay' || intent === 'parallel') return intent;
  return 'parallel';
}

export function runModeToIntent(mode: RunMode): ComposerIntent {
  if (mode === 'collaborate') return 'team';
  if (mode === 'council' || mode === 'relay' || mode === 'parallel') return mode;
  return 'auto';
}

export function showsAgentPicker(intent: ComposerIntent): boolean {
  return intent !== 'auto' && intent !== 'team';
}

export function listReadyProviders(providers: ProviderHealth[]): ProviderId[] {
  if (providers.length === 0) return [...PROVIDER_IDS];
  const mockMode = providers.some((p) => p.transport === 'mock');
  return PROVIDER_IDS.filter((id) => {
    const health = providers.find((p) => p.provider === id);
    if (!health) return mockMode;
    return Boolean(health.enabled && health.ready);
  });
}

export function noReadyProviders(providers: ProviderHealth[]): boolean {
  return providers.length > 0 && listReadyProviders(providers).length === 0;
}

export function normalizeRunRecord(run: RunRecord): RunRecord {
  return {
    ...run,
    selectedAgents: Array.isArray(run.selectedAgents) ? run.selectedAgents : [],
    moderatorAgent: run.moderatorAgent ?? null,
    configSnapshot:
      run.configSnapshot && typeof run.configSnapshot === 'object' ? run.configSnapshot : {},
    planJson: run.planJson ?? null,
    artifactMd: run.artifactMd ?? null,
  };
}

const WORK_ITEM_STATUS_RANK: Record<WorkItemRecord['status'], number> = {
  pending: 0,
  reassigned: 1,
  running: 2,
  completed: 3,
  failed: 3,
  skipped: 3,
};

export function mergeWorkItems(
  existing: WorkItemRecord[],
  incoming: WorkItemRecord[]
): WorkItemRecord[] {
  if (incoming.length === 0) return existing;
  const byId = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) {
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, item);
      continue;
    }
    const prevRank = WORK_ITEM_STATUS_RANK[prev.status] ?? 0;
    const nextRank = WORK_ITEM_STATUS_RANK[item.status] ?? 0;
    byId.set(
      item.id,
      nextRank >= prevRank
        ? { ...prev, ...item }
        : { ...item, ...prev, title: item.title || prev.title, role: item.role || prev.role }
    );
  }
  return Array.from(byId.values());
}

export function composerPillLabel(opts: {
  intent: ComposerIntent;
  providers: ProviderHealth[];
  selectedAgents: ProviderId[];
}): string {
  const { intent, providers, selectedAgents } = opts;
  if (intent === 'auto') {
    const ready = listReadyProviders(providers);
    if (ready.length === 1 && ready[0]) {
      return `Auto (${AGENT_META[ready[0]].name})`;
    }
    return 'Auto';
  }
  if (intent === 'team') return 'Team';
  if (intent === 'single') {
    const picked = selectedAgents[0];
    return picked ? AGENT_META[picked].name : 'Single';
  }
  return MODE_LABELS[intentToRunMode(intent)].short;
}

export function formatRoutingBadgeLabel(run: RunRecord): string | null {
  const decision = readRunRouteDecision(run);
  const singleAgent =
    run.selectedAgents.length === 1 ? run.selectedAgents[0] : decision?.provider ?? null;
  if (!singleAgent && decision?.outcome !== 'single') return null;
  if (run.mode !== 'parallel' && decision?.outcome !== 'single') return null;
  if (run.selectedAgents.length > 1) return null;

  const agentId = singleAgent ?? run.selectedAgents[0];
  if (!agentId) return null;
  const agentName = AGENT_META[agentId]?.name ?? agentId;
  const detail = decision?.reason?.trim() || (decision ? TASK_CLASS_LABELS[decision.taskClass] : '');
  if (decision?.policy === 'auto') {
    return detail ? `Auto → ${agentName} · ${detail}` : `Auto → ${agentName}`;
  }
  return detail ? `${agentName} · ${detail}` : `${agentName} · Single model`;
}

export function shouldShowRoutingBadge(run: RunRecord): boolean {
  if (run.mode !== 'parallel') return false;
  if (run.selectedAgents.length !== 1) return false;
  const decision = readRunRouteDecision(run);
  if (decision?.policy === 'auto') return true;
  return run.selectedAgents.length === 1;
}

export function countHealthyProviders(providers: ProviderHealth[]): number {
  return listReadyProviders(providers).length;
}

export function deriveCollaboratePhase(
  run: RunRecord,
  rounds: RunRoundRecord[],
  messages: MessageRecord[],
  workItems: WorkItemRecord[] = []
): CollaborateUiPhase {
  if (!isRunActive(run.status)) return 'done';

  const streaming = [...messages].reverse().find((m) => m.status === 'streaming');
  if (streaming?.kind === 'team_converge' || streaming?.kind === 'reply') return 'converge';
  if (streaming?.kind === 'team_revision') return 'revision';
  if (streaming?.kind === 'team_review') return 'review';
  if (streaming?.kind === 'subtask') return 'specialists';
  if (workItems.some((item) => item.runId === run.id && item.status === 'running')) {
    return 'specialists';
  }
  if (streaming?.kind === 'team_plan') return 'plan';

  const running = [...rounds].reverse().find((r) => r.status === 'running' || r.status === 'pending');
  const latest = running ?? rounds[rounds.length - 1];
  const kind = latest?.roundKind;
  if (kind === 'team_revision') return 'revision';
  if (kind === 'team_converge') return 'converge';
  if (kind === 'team_review') return 'review';
  if (kind === 'subtask') return 'specialists';
  if (kind === 'team_plan' || kind === 'direct') return kind === 'direct' ? 'converge' : 'plan';
  if (messages.some((m) => m.kind === 'team_converge')) return 'converge';
  if (messages.some((m) => m.kind === 'team_review')) return 'review';
  if (messages.some((m) => m.kind === 'subtask' || m.kind === 'team_revision')) return 'specialists';
  return 'plan';
}

export type TeamAgentLiveStatus =
  | 'queued'
  | 'waiting'
  | 'streaming'
  | 'done'
  | 'reassigned'
  | 'error';

export interface TeamAgentRowModel {
  agentId: ProviderId;
  roleLabel: string;
  title: string;
  status: TeamAgentLiveStatus;
  snippet: string;
  message: MessageRecord | null;
}

function firstLineSnippet(text: string, max = 88): string {
  const line = text
    .split('\n')
    .map((part) => part.replace(/^#+\s*/, '').trim())
    .find((part) => part.length > 0);
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function workItemStatusToLive(status: WorkItemRecord['status']): TeamAgentLiveStatus {
  if (status === 'running') return 'streaming';
  if (status === 'completed') return 'done';
  if (status === 'reassigned') return 'reassigned';
  if (status === 'failed') return 'error';
  return 'queued';
}

function messageStatusToLive(status: MessageRecord['status']): TeamAgentLiveStatus {
  if (status === 'streaming') return 'streaming';
  if (status === 'completed') return 'done';
  if (status === 'error' || status === 'aborted' || status === 'interrupted') return 'error';
  return 'queued';
}

/** Titles of the inputs a subtask that has not started is still waiting for. */
function unfinishedInputs(
  item: WorkItemRecord,
  plan: TeamPlan | null,
  runItems: WorkItemRecord[]
): string[] {
  if (item.status !== 'pending') return [];
  const dependsOn = plan?.subtasks.find((st) => st.id === item.subtaskId)?.dependsOn ?? [];
  return runItems
    .filter(
      (other) =>
        dependsOn.includes(other.subtaskId) &&
        (other.status === 'pending' || other.status === 'running' || other.status === 'reassigned')
    )
    .map((other) => other.title);
}

export function buildTeamAgentRows(opts: {
  run: RunRecord;
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  phase: CollaborateUiPhase;
}): TeamAgentRowModel[] {
  const { run, messages, workItems, phase } = opts;
  const plan = parseTeamPlan(run.planJson);
  const runItems = workItems.filter((item) => item.runId === run.id);
  const agentIds = new Set<ProviderId>(run.selectedAgents);
  for (const item of runItems) agentIds.add(item.owner);
  for (const msg of messages) {
    if (msg.agentId) agentIds.add(msg.agentId);
  }
  if (phase === 'plan' && runItems.length === 0) {
    const lead = run.moderatorAgent ?? run.selectedAgents[0];
    if (lead) {
      agentIds.clear();
      agentIds.add(lead);
    }
  }

  const rows: TeamAgentRowModel[] = [];
  for (const agentId of PROVIDER_IDS) {
    if (!agentIds.has(agentId)) continue;
    const owned = runItems.filter((w) => w.owner === agentId).reverse();
    const item =
      owned.find((w) => w.status === 'running') ??
      owned.find((w) => w.status === 'pending') ??
      owned[0];
    const waitsFor = item ? unfinishedInputs(item, plan, runItems) : [];
    const agentMessages = messages.filter((m) => m.agentId === agentId);
    const latest = agentMessages[agentMessages.length - 1] ?? null;
    const planSubtask = plan?.subtasks.find((st) => st.owner === agentId);

    let status: TeamAgentLiveStatus = 'queued';
    if (item) {
      status = waitsFor.length > 0 ? 'waiting' : workItemStatusToLive(item.status);
    } else if (latest) {
      status = messageStatusToLive(latest.status);
    } else if (phase === 'plan' && (run.moderatorAgent === agentId || agentId === run.selectedAgents[0])) {
      status = messages.some((m) => m.kind === 'team_plan' && m.status === 'streaming')
        ? 'streaming'
        : 'queued';
    }

    if (phase === 'review' && latest?.kind === 'team_review') {
      status = messageStatusToLive(latest.status);
    }
    if (phase === 'converge' && latest?.kind === 'team_converge') {
      status = messageStatusToLive(latest.status);
    }
    if (phase === 'revision' && latest?.kind === 'team_revision') {
      status = messageStatusToLive(latest.status);
    }

    const roleLabel =
      item?.role ||
      planSubtask?.role ||
      latest?.stepRoleLabel ||
      (phase === 'plan' && (run.moderatorAgent === agentId || latest?.kind === 'team_plan')
        ? 'Lead'
        : phase === 'review'
          ? 'Reviewer'
          : phase === 'converge' && latest?.kind === 'team_converge'
            ? 'Converging'
            : 'Specialist');

    const title =
      item?.title ||
      planSubtask?.title ||
      (latest?.kind === 'team_plan'
        ? 'Work plan'
        : latest?.kind === 'team_review'
          ? 'Cross-review'
          : latest?.kind === 'team_converge'
            ? 'Final answer'
            : AGENT_META[agentId].name);

    rows.push({
      agentId,
      roleLabel,
      title,
      status,
      snippet:
        status === 'waiting'
          ? `Waiting for ${waitsFor.join(', ')}`
          : latest?.content
            ? firstLineSnippet(latest.content)
            : '',
      message: status === 'waiting' ? null : latest,
    });
  }
  return rows;
}

export function teamworkStepCount(rounds: RunRoundRecord[], messages: MessageRecord[]): number {
  if (rounds.length > 0) return rounds.length;
  const kinds = new Set(messages.map((m) => m.kind));
  return kinds.size;
}

export interface TurnGroup {
  key: string;
  run: RunRecord | null;
  promptMessage: MessageRecord | null;
  interjections: MessageRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  createdAt: number;
}

/**
 * Groups flat thread messages + runs + rounds into chronological visual turns.
 */
export function groupThreadTurns(
  runs: RunRecord[],
  rounds: RunRoundRecord[],
  messages: MessageRecord[]
): TurnGroup[] {
  const runMap = new Map<string, RunRecord>();
  for (const r of runs) runMap.set(r.id, r);

  const roundsByRun = new Map<string, RunRoundRecord[]>();
  for (const rd of rounds) {
    const list = roundsByRun.get(rd.runId) ?? [];
    list.push(rd);
    roundsByRun.set(rd.runId, list);
  }
  for (const list of roundsByRun.values()) {
    list.sort((a, b) => a.roundIndex - b.roundIndex);
  }

  const msgsByRun = new Map<string, MessageRecord[]>();
  const orphanMsgs: MessageRecord[] = [];
  const promptById = new Map<string, MessageRecord>();

  for (const m of messages) {
    if (m.role === 'user' && m.kind === 'prompt') {
      promptById.set(m.id, m);
    }
    if (m.runId && runMap.has(m.runId)) {
      const list = msgsByRun.get(m.runId) ?? [];
      list.push(m);
      msgsByRun.set(m.runId, list);
    } else if (m.role === 'user' && m.kind === 'prompt') {
      // Might be referenced via run.triggerMsgId
      orphanMsgs.push(m);
    } else {
      orphanMsgs.push(m);
    }
  }

  const claimedPromptIds = new Set<string>();
  const groups: TurnGroup[] = [];

  for (const run of runs) {
    const runMsgs = (msgsByRun.get(run.id) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt);
    let promptMessage: MessageRecord | null = null;
    if (run.triggerMsgId && promptById.has(run.triggerMsgId)) {
      promptMessage = promptById.get(run.triggerMsgId) ?? null;
      if (promptMessage) claimedPromptIds.add(promptMessage.id);
    }
    if (!promptMessage) {
      const inlinePrompt = runMsgs.find((m) => m.role === 'user' && m.kind === 'prompt');
      if (inlinePrompt) {
        promptMessage = inlinePrompt;
        claimedPromptIds.add(inlinePrompt.id);
      }
    }

    const interjections = runMsgs.filter((m) => m.kind === 'interjection');
    const agentMsgs = runMsgs.filter(
      (m) => m.role !== 'user' && m.kind !== 'prompt' && m.kind !== 'interjection'
    );

    groups.push({
      key: run.id,
      run,
      promptMessage,
      interjections,
      rounds: roundsByRun.get(run.id) ?? [],
      messages: agentMsgs,
      createdAt: promptMessage?.createdAt ?? run.startedAt,
    });
  }

  for (const m of orphanMsgs) {
    if (claimedPromptIds.has(m.id)) continue;
    groups.push({
      key: `msg-${m.id}`,
      run: null,
      promptMessage: m.role === 'user' ? m : null,
      interjections: [],
      rounds: [],
      messages: m.role === 'user' ? [] : [m],
      createdAt: m.createdAt,
    });
  }

  groups.sort((a, b) => a.createdAt - b.createdAt);
  return groups;
}

export function isRunActive(status: RunRecord['status'] | null | undefined): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'waiting_steer' ||
    status === 'paused_on_error'
  );
}

export function isMessageFinalized(status: MessageRecord['status'] | null | undefined): boolean {
  return status === 'completed' || status === 'error' || status === 'aborted' || status === 'interrupted';
}

/**
 * Day-1 default agent chips: prefer providers that report ready.
 * Mock mode and "none ready" keep all three so demos and empty health still work.
 */
export function selectDefaultAgentsFromHealth(providers: ProviderHealth[]): ProviderId[] {
  const mockMode = providers.some((p) => p.transport === 'mock');
  if (mockMode || providers.length === 0) {
    return [...PROVIDER_IDS];
  }
  const ready = PROVIDER_IDS.filter((id) => {
    const health = providers.find((p) => p.provider === id);
    return Boolean(health?.enabled && health.ready);
  });
  return ready.length > 0 ? ready : [...PROVIDER_IDS];
}
