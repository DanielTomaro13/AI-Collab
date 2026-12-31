import {
  NOT_READY_REASONS,
  PROVIDER_IDS,
  RouteDecisionSchema,
  TeamPlanSchema,
  TeamReviewSchema,
  inOrder,
  isBuiltIn,
  type BuiltInId,
  type CouncilLens,
  type CritiqueVerdict,
  type MessageRecord,
  type ProviderHealth,
  type ProviderId,
  type RelayStepConfig,
  type RouteDecision,
  type RunMode,
  type RunRecord,
  type RunRoundRecord,
  type SynthesisVerdict,
  type TeamPlan,
  type TeamReview,
  type WorkItemRecord,
} from '../../shared/types.js';
import { chosenByItself, linkedOnes, type LinkedState } from '../../shared/linked.js';
import { describeLeftOut, describeNotReady, isSetUp } from '../../shared/readiness.js';
import { TASK_CLASS_LABELS } from '../../shared/routing.js';
import { readExtras } from '../../shared/run-extras.js';
import { agentName, formatMoment, joinNames, linkedLook, nameAgents } from '../../shared/wording.js';
import {
  gotPlace,
  workKindOf,
  workStart,
  type TeamQuestion,
  type WorkKind,
} from '../../shared/workload.js';
import { describeLatestActivity } from './access.js';
import { countWords, plainDetail, visibleText } from './readable.js';

export { isSetUp, joinNames };

export interface AgentMeta {
  id: ProviderId;
  name: string;
  cliName: string;
  colorClass: string;
}

export const AGENT_META: Record<BuiltInId, AgentMeta> = {
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    cliName: 'agy',
    colorClass: 'agent-antigravity',
  },
  claude: {
    id: 'claude',
    name: 'Claude',
    cliName: 'claude',
    colorClass: 'agent-claude',
  },
  grok: {
    id: 'grok',
    name: 'Grok',
    cliName: 'grok',
    colorClass: 'agent-grok',
  },
  codex: {
    id: 'codex',
    name: 'ChatGPT',
    cliName: 'codex',
    colorClass: 'agent-codex',
  },
};

/** The same for every agent. A linked AI has its name from the server and one of three colours. */
export function agentMeta(id: ProviderId): AgentMeta {
  if (isBuiltIn(id)) return AGENT_META[id];
  const name = agentName(id);
  return { id, name, cliName: name, colorClass: `agent-own-${linkedLook(id).colour}` };
}

/** For `data-agent`, where the styles find the colour. */
export const agentKey = (id: ProviderId): string => (isBuiltIn(id) ? id : `own-${linkedLook(id).colour}`);

/** Who everybody starts with. ChatGPT only appears once it is set up. */
const USUAL_AGENTS: readonly ProviderId[] = PROVIDER_IDS.filter((id) => id !== 'codex');

/** The four in their usual order, then the linked AIs in the order in which they were linked. */
const inPickers = (providers: readonly ProviderHealth[]): ProviderHealth[] => [
  ...PROVIDER_IDS.flatMap((id) => providers.find((p) => p.provider === id) ?? []),
  ...providers.filter((p) => !isBuiltIn(p.provider)),
];
const idsOf = (providers: readonly ProviderHealth[]): ProviderId[] => providers.map(({ provider }) => provider);

/** Agents to offer in pickers. Before the first health check these are the usual ones. */
export function listAvailableAgents(providers: ProviderHealth[]): ProviderId[] {
  if (providers.length === 0) return [...USUAL_AGENTS];
  return idsOf(inPickers(providers).filter(isSetUp));
}

/**
 * The chosen agents that can still be asked, or those that a new conversation begins with. A linked AI stays chosen
 * also when it was switched off or removed: whoever chose a private one is not given another without a word.
 */
export function usableAgents(chosen: ProviderId[], providers: ProviderHealth[]): ProviderId[] {
  const available = listAvailableAgents(providers);
  const kept = chosen.filter((id) => available.includes(id) || !isBuiltIn(id));
  return kept.length > 0 ? kept : selectDefaultAgentsFromHealth(providers);
}

const RELAY_ROLES = ['Draft', 'Critique', 'Refine'] as const;

/** The first three agents, each with one of the usual roles. More steps can be added by hand. */
export function defaultRelaySteps(agents: ProviderId[]): RelayStepConfig[] {
  return RELAY_ROLES.flatMap((role, i) => (agents[i] ? [{ agentId: agents[i], role }] : []));
}

export const COMPOSER_INTENTS = [
  'auto',
  'team',
  'single',
  'parallel',
  'council',
  'relay',
] as const;
export type ComposerIntent = (typeof COMPOSER_INTENTS)[number];

export const MODE_LABELS: Record<RunMode, { label: string; desc: string }> = {
  parallel: {
    label: 'Ask Selected',
    desc: 'Everyone you pick answers, and you compare',
  },
  council: {
    label: 'Work It Out',
    desc: 'They write apart, check each other and settle on one answer',
  },
  relay: {
    label: 'Relay',
    desc: 'One agent after another, each with its own job',
  },
  collaborate: {
    label: 'Team',
    desc: 'They plan, share the work, check each other and write one answer',
  },
};

export const COLLABORATE_PHASES = [
  'plan',
  'specialists',
  'answers',
  'review',
  'revision',
  'converge',
  'done',
] as const;
export type CollaborateUiPhase = (typeof COLLABORATE_PHASES)[number];

/** Finishes the sentence `Step 2 of 4: …`. */
export const COLLABORATE_PHASE_LABELS: Record<CollaborateUiPhase, string> = {
  plan: 'making a plan',
  specialists: 'writing',
  answers: "answering each other's questions",
  review: "checking each other's work",
  revision: 'fixing what was found',
  converge: 'writing the final answer',
  done: 'finished',
};

export const LENS_LABELS: Record<CouncilLens, { label: string; desc: string }> = {
  balanced: {
    label: 'Balanced',
    desc: 'Separate drafts, honest criticism, one fair answer',
  },
  'red-team': {
    label: 'Critical',
    desc: 'Looks for weak points and what could go wrong',
  },
  'architect-pragmatist': {
    label: 'Ideal or practical',
    desc: 'Weighs the best design against what is quick to do',
  },
  'fact-check': {
    label: 'Fact check',
    desc: 'Questions every claim that has no proof',
  },
};

export function formatRelativeTime(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d`;
  return formatDay(tsMs);
}

/** `Dec 3`, with the year when it is not this one. */
export function formatDay(tsMs: number, now = Date.now()): string {
  const date = new Date(tsMs);
  const thisYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: thisYear ? undefined : 'numeric',
  });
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

/** Running time that changes once a second: `0:08`, `2:41`, `1:02:09`. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours > 0
    ? `${hours}:${two(minutes)}:${two(total % 60)}`
    : `${minutes}:${two(total % 60)}`;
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

/** The state of a linked AI where there is room for a word or two. */
const LINKED_BADGES: Record<Exclude<LinkedState, 'ready'>, ChipBadge> = {
  off: { statusClass: 'offline', badgeText: 'Off' },
  not_here: { statusClass: 'offline', badgeText: 'Not linked here' },
  away: { statusClass: 'offline', badgeText: 'No answer now' },
  key: { statusClass: 'auth', badgeText: 'New key' },
  no_credit: { statusClass: 'cooldown', badgeText: 'No credit' },
  rest: { statusClass: 'cooldown', badgeText: 'Short break' },
};

interface ChipBadge {
  statusClass: 'ready' | 'cooldown' | 'auth' | 'offline';
  badgeText: string | null;
}

export function getProviderChipBadge(health?: ProviderHealth): ChipBadge {
  if (!health) {
    return { statusClass: 'offline', badgeText: null };
  }
  if (health.linked) {
    const { state } = health.linked;
    return state === 'ready' ? { statusClass: 'ready', badgeText: null } : LINKED_BADGES[state];
  }
  if (!health.enabled) {
    return { statusClass: 'offline', badgeText: 'Off' };
  }
  if (isLoginExpired(health)) {
    return { statusClass: 'auth', badgeText: 'Log in' };
  }
  if (health.circuitState === 'open_quota') {
    const until = health.resetsAtMs ?? health.cooldownUntilMs;
    return {
      statusClass: 'cooldown',
      badgeText: until ? `Resets ${formatMoment(until)}` : 'Limit reached',
    };
  }
  if (health.circuitState === 'open_infra') {
    return { statusClass: 'cooldown', badgeText: 'Short break' };
  }
  if (!health.ready) {
    return { statusClass: 'offline', badgeText: 'Not ready' };
  }
  return { statusClass: 'ready', badgeText: null };
}

export const CONSENSUS_WORDS = {
  unanimous: 'Consensus reached',
  majority: 'Majority verdict',
  split: 'Split verdict',
} as const;

/** What an agent did with its own view after it read the others. */
export const STANCE_WORDS = {
  kept: 'Kept its view',
  revised: 'Changed its view',
  merged: 'Combined both views',
} as const;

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
  return intent === 'single' || intent === 'parallel' || intent === 'council';
}

/** Everybody who can answer when the owner asks for it. */
export function listReadyProviders(providers: ProviderHealth[]): ProviderId[] {
  if (providers.length === 0) return [...USUAL_AGENTS];
  return idsOf(inPickers(providers).filter((health) => health.enabled && health.ready));
}

/** More linked AIs than this never answer without being chosen. */
const MOST_BY_ITSELF = 3;

/** Whom the app asks when nobody is chosen: the ready ones of the four, or the linked AIs that it may take by itself. */
export function listByItself(providers: ProviderHealth[]): ProviderId[] {
  if (providers.length === 0) return [...USUAL_AGENTS];
  const ids = idsOf(chosenByItself(inPickers(providers), 'auto'));
  return ids.some(isBuiltIn) ? ids : ids.slice(0, MOST_BY_ITSELF);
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
    const [only, ...others] = listByItself(providers);
    return only && others.length === 0 ? `Auto (${agentName(only)})` : 'Auto';
  }
  if (intent === 'single') {
    const picked = selectedAgents[0];
    return picked ? agentName(picked) : 'Single';
  }
  return MODE_LABELS[intentToRunMode(intent)].label;
}

/** Words that stored routes used before their reasons were written for people. */
const INTERNAL_REASON = /heuristic|specialist|conversational|factual|healthy|routing|routed|honored/i;

/** Who Auto gave the question to, and why. Nothing for a choice the owner made. */
export function formatRoutingBadgeLabel(run: RunRecord): string | null {
  const decision = readRunRouteDecision(run);
  const singleAgent =
    run.selectedAgents.length === 1 ? run.selectedAgents[0] : decision?.provider ?? null;
  if (!singleAgent && decision?.outcome !== 'single') return null;
  if (run.mode !== 'parallel' && decision?.outcome !== 'single') return null;
  if (run.selectedAgents.length > 1) return null;

  const agentId = singleAgent ?? run.selectedAgents[0];
  if (!agentId) return null;
  const who = agentName(agentId);
  if (!decision) return who;
  if (decision.policy !== 'auto' || decision.source === 'mention') return null;
  const why = INTERNAL_REASON.test(decision.reason) ? TASK_CLASS_LABELS[decision.taskClass] : decision.reason;
  return `Auto → ${who} · ${why}`;
}

/** Who was asked for but did not answer, and who does it instead. */
export function describeStandIns(run: RunRecord): string | null {
  const { leftOut, insteadOf } = readRunRouteDecision(run) ?? {};
  if (run.selectedAgents.length === 0) return null;
  if (insteadOf) return `${describeNotReady(insteadOf)}, so ${nameAgents(run.selectedAgents)} answers.`;
  return leftOut?.length ? describeLeftOut(leftOut, run.selectedAgents, run.mode) : null;
}

export function shouldShowRoutingBadge(run: RunRecord): boolean {
  if (run.mode !== 'parallel') return false;
  if (run.selectedAgents.length !== 1) return false;
  const decision = readRunRouteDecision(run);
  if (decision?.policy === 'auto') return true;
  return run.selectedAgents.length === 1;
}

/**
 * How many would take over an answer as a team: whom the app asks by itself, and the linked AI that wrote the answer.
 * No other company joins them.
 */
export function countTeam(run: Pick<RunRecord, 'selectedAgents'>, providers: ProviderHealth[]): number {
  const ready = listReadyProviders(providers);
  const byItself = listByItself(providers).filter(
    (id) => providers.find(({ provider }) => provider === id)?.linked?.place !== 'company'
  );
  return new Set([...byItself, ...linkedOnes(run.selectedAgents).filter((id) => ready.includes(id))]).size;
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
  if (streaming?.kind === 'team_answer') return 'answers';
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
  if (kind === 'team_answer') return 'answers';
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
  | 'error'
  /** Its part went to somebody else, and nothing has come in its place yet. */
  | 'free'
  /** The owner stopped it. */
  | 'stopped';

export interface TeamAgentRowModel {
  agentId: ProviderId;
  roleLabel: string;
  title: string;
  status: TeamAgentLiveStatus;
  /** What the agent is doing or has done, as a short sentence. */
  step: string;
  /** Titles of its other parts that nobody works on yet. */
  later: string[];
  /** What a waiting agent waits for, otherwise the first line it wrote. */
  snippet: string;
  /** The last thing it searched or read, while it works. */
  activity: string | null;
  /** When the work that is running now began. */
  startedAt: number | null;
  /** How long the finished work took. */
  tookMs: number | null;
  wordCount: number;
  message: MessageRecord | null;
}

const WAITS_FOR_PLACE = 'Waiting for a free place';
/** The four wait while many agents work. A linked AI waits while its computer works for somebody else. */
export const waitsFor = (agentId: ProviderId | null | undefined): string =>
  agentId && !isBuiltIn(agentId) ? 'Waits for its turn' : WAITS_FOR_PLACE;

/** What comes next, for the kinds of work that have no title. */
export const NEXT_WORDS: Partial<Record<WorkKind, string>> = {
  plan: 'the plan',
  merge: 'the final answer',
  review: "checking the others' work",
};

/** `Waiting for a free place. Next: “Budget”` */
export function describeQueued(step: { kind?: WorkKind; title: string | null; agentId?: ProviderId | null }): string {
  const what = step.title ? `“${step.title}”` : step.kind && NEXT_WORDS[step.kind];
  return waitsFor(step.agentId) + (what ? `. Next: ${what}` : '');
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
  if (status === 'aborted') return 'stopped';
  if (status === 'error' || status === 'interrupted') return 'error';
  return 'queued';
}

const isOpenPart = ({ status }: WorkItemRecord) =>
  status === 'pending' || status === 'running' || status === 'reassigned';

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
        dependsOn.includes(other.subtaskId) && isOpenPart(other)
    )
    .map((other) => other.title);
}

/** The agent that failed at a subtask, or had to give it away, before its present owner took it over. */
export function takenOverFrom(item: WorkItemRecord, messages: MessageRecord[]): ProviderId | null {
  const failed = messages.find(
    (m) =>
      m.kind === 'subtask' &&
      (m.status === 'error' || m.status === 'aborted') &&
      m.stepRoleLabel === item.role &&
      m.agentId !== item.owner,
  );
  return failed?.agentId ?? null;
}

/** The part an agent was writing when the user gave it to somebody else. */
function handedOver(message: MessageRecord | null, runItems: WorkItemRecord[]): WorkItemRecord | null {
  if (message?.kind !== 'subtask' || message.status !== 'aborted') return null;
  return (
    runItems.find((i) => i.role === message.stepRoleLabel && i.owner !== message.agentId) ?? null
  );
}

/** What an agent answers its teammates: `Answering Claude: “Which permit?”`. */
function describeAnswering(verb: string, agentId: ProviderId, questions: TeamQuestion[]): string {
  const asked = questions.filter((q) => q.to === agentId);
  if (asked.length === 0) return `${verb} a question from a teammate`;
  return `${verb} ${asked.map((q) => `${agentName(q.from)}: “${q.question}”`).join(' ')}`;
}

const quoted = (title: string) => `“${title}”`;

/** The part a text belongs to. Until the server names it, the role tells. */
function findPart(message: MessageRecord, items: WorkItemRecord[]): WorkItemRecord | undefined {
  if (message.kind !== 'subtask' && message.kind !== 'team_revision') return undefined;
  return (
    items.find((i) => i.messageId === message.id) ??
    items.find((i) => i.role === message.stepRoleLabel)
  );
}

function describeRowStep(opts: {
  agentId: ProviderId;
  questions: TeamQuestion[];
  status: TeamAgentLiveStatus;
  item: WorkItemRecord | undefined;
  /** More than one when an agent writes several parts at once. */
  writing: WorkItemRecord[];
  latest: MessageRecord | null;
  waitsFor: string[];
  runItems: WorkItemRecord[];
  messages: MessageRecord[];
}): string {
  const { agentId, questions, status, item, writing, latest, waitsFor, runItems, messages } = opts;
  if (status === 'waiting') {
    if (latest?.status !== 'streaming') return `Waiting for ${joinNames(waitsFor.map(quoted))}`;
    return describeQueued({ kind: workKindOf(latest.kind), title: writing.at(-1)?.title ?? null, agentId: latest.agentId });
  }
  const section = item ? `“${item.title}”` : 'its part';

  if (status === 'streaming') {
    if (writing.length > 1) return `Writing ${joinNames(writing.map((i) => quoted(i.title)))}`;
    const from = item ? takenOverFrom(item, messages) : null;
    switch (latest?.status === 'streaming' ? latest.kind : 'subtask') {
      case 'team_plan':
        return 'Making the plan';
      case 'team_review':
        return "Checking the others' work";
      case 'team_answer':
        return describeAnswering('Answering', agentId, questions);
      case 'team_revision':
        return `Fixing ${section}`;
      case 'team_converge':
      case 'reply':
        return 'Writing the final answer';
      default:
        return `Writing ${section}${from ? `, taken over from ${agentName(from)}` : ''}`;
    }
  }
  if (status === 'reassigned') return `Taking over ${section}`;
  if (status === 'done') {
    if (latest?.kind === 'team_plan' && !item) return 'Made the plan';
    if (latest?.kind === 'team_review') return "Checked the others' work";
    if (latest?.kind === 'team_answer') return describeAnswering('Answered', agentId, questions);
    const open = questions.find((q) => q.from === agentId && q.answer === null);
    if (open) return `Asked ${agentName(open.to)}: “${open.question}”`;
    if (latest?.kind === 'team_converge' || latest?.kind === 'reply') return 'Wrote the final answer';
    return `Finished ${section}`;
  }
  if (status === 'stopped') return item ? `You stopped its work on ${section}` : 'You stopped it';
  if (status === 'error') {
    if (latest?.kind === 'team_review') return 'Could not check the work';
    if (latest?.kind === 'team_answer') return 'Could not answer a teammate';
    if (latest?.kind === 'team_converge') return 'Could not write the final answer';
    const heir = runItems.find((i) => i.role === latest?.stepRoleLabel && i.owner !== latest?.agentId);
    return heir
      ? `Could not finish “${heir.title}”. ${agentName(heir.owner)} took it over.`
      : `Could not finish ${section}`;
  }
  const given = handedOver(latest, runItems);
  if (given && status === 'free') return `Gave “${given.title}” to ${agentName(given.owner)}`;
  return item ? `Next: ${section}` : 'Waiting for the next step';
}

export function buildTeamAgentRows(opts: {
  run: RunRecord;
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  phase: CollaborateUiPhase;
  questions?: TeamQuestion[];
}): TeamAgentRowModel[] {
  const { run, messages, workItems, phase } = opts;
  const questions = (opts.questions ?? []).filter((q) => q.runId === run.id);
  const plan = parseTeamPlan(run.planJson);
  // Skipped parts were left out of the plan: nobody works on them.
  const runItems = workItems.filter((item) => item.runId === run.id && item.status !== 'skipped');
  const lead = run.moderatorAgent ?? run.selectedAgents[0];
  const planning = phase === 'plan' && runItems.length === 0;
  const solo = plan?.execution === 'solo' ? (plan.soloAgent ?? lead) : null;
  const alone = planning ? lead : solo;
  const agentIds = new Set<ProviderId>(alone ? [alone] : run.selectedAgents);
  if (!planning) {
    for (const item of runItems) agentIds.add(item.owner);
    for (const msg of messages) if (msg.agentId) agentIds.add(msg.agentId);
  }

  return inOrder(agentIds).map((agentId) => {
    const owned = runItems.filter((w) => w.owner === agentId).reverse();
    const own = messages.filter((m) => m.agentId === agentId);
    const open = own.filter((m) => m.status === 'streaming');
    const working = open.filter(gotPlace);
    /** What it works on, or else what is first in line for a free place. */
    const live = working.length > 0 ? working : open.slice(0, 1);
    const writing = live.flatMap((m) => findPart(m, owned) ?? []);
    const item =
      writing.at(-1) ??
      owned.find((w) => w.status === 'running') ??
      owned.find((w) => w.status === 'pending') ??
      owned[0];
    const waitsFor = item ? unfinishedInputs(item, plan, runItems) : [];
    const latest = live.at(-1) ?? own.at(-1) ?? null;

    let status: TeamAgentLiveStatus = 'queued';
    if (working.length > 0) status = 'streaming';
    else if (live.length > 0) status = 'waiting';
    else if (waitsFor.length > 0) status = 'waiting';
    else if (item && (phase === 'plan' || phase === 'specialists')) {
      status = workItemStatusToLive(item.status);
      if (status === 'error' && latest?.status === 'aborted') status = 'stopped';
    } else if (handedOver(latest, runItems)) status = 'free';
    else if (latest) status = messageStatusToLive(latest.status);
    else if (item) status = workItemStatusToLive(item.status);

    const hasNext = status === 'streaming' || status === 'queued' || live.length > 0;
    const later = owned.filter((w) => w !== item && !writing.includes(w) && isOpenPart(w)).reverse();
    const kind = latest?.kind;
    const roleLabel =
      kind === 'team_converge' || (planning && agentId === lead)
        ? 'Lead'
        : item?.role || latest?.stepRoleLabel || (kind === 'team_review' ? 'Reviewer' : agentId === lead ? 'Lead' : 'Teammate');
    const message = status === 'waiting' ? null : latest;
    const text = message ? visibleText(message) : '';

    return {
      agentId,
      roleLabel,
      title:
        item?.title ??
        (kind === 'team_plan'
          ? 'Work plan'
          : kind === 'team_review'
            ? 'Review'
            : kind === 'team_converge'
              ? 'Final answer'
              : agentName(agentId)),
      status,
      step: describeRowStep({ agentId, questions, status, item, writing, latest, waitsFor, runItems, messages }),
      snippet:
        status === 'waiting' && waitsFor.length > 0
          ? `Waiting for ${waitsFor.join(', ')}`
          : firstLineSnippet(text),
      later: hasNext ? later.map((w) => w.title) : [],
      activity: live.length === 1 ? describeLatestActivity(live[0]!) : null,
      startedAt: working[0]
        ? workStart(working[0])
        : status === 'streaming'
          ? (item?.updatedAt ?? null)
          : null,
      tookMs: status === 'done' ? (latest?.latencyMs ?? null) : null,
      wordCount: live.reduce((n, m) => n + countWords(visibleText(m)), 0),
      message,
    };
  });
}

export interface TurnGroup {
  key: string;
  run: RunRecord | null;
  promptMessage: MessageRecord | null;
  interjections: MessageRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  createdAt: number;
  /** All runs of a workflow share one turn. `run` is the newest of them. */
  workflow?: { id: string; runs: RunRecord[] };
}

const workflowOf = (run: RunRecord | null | undefined) => readExtras(run)?.partOf?.workflow;

/** The turn a run is shown in. */
export function turnKeyOf(run: RunRecord): string {
  const workflow = workflowOf(run);
  return workflow ? `workflow-${workflow}` : run.id;
}

/** Makes one turn of all parts of a workflow, where the first of them stands. */
function joinWorkflows(turns: TurnGroup[]): TurnGroup[] {
  const partsOf = new Map<string, TurnGroup[]>();
  for (const turn of turns) {
    const id = workflowOf(turn.run);
    if (id) partsOf.set(id, [...(partsOf.get(id) ?? []), turn]);
  }
  if (partsOf.size === 0) return turns;
  return turns.flatMap((turn) => {
    const id = workflowOf(turn.run);
    if (!id) return [turn];
    const parts = partsOf.get(id) ?? [];
    if (parts[0] !== turn) return [];
    const inOrder = [...parts].sort((a, b) => a.run!.startedAt - b.run!.startedAt);
    return [
      {
        ...inOrder[0]!,
        key: turnKeyOf(turn.run!),
        run: inOrder.at(-1)!.run,
        interjections: inOrder.flatMap((part) => part.interjections),
        rounds: inOrder.flatMap((part) => part.rounds),
        messages: inOrder.flatMap((part) => part.messages),
        workflow: { id, runs: inOrder.map((part) => part.run!) },
      },
    ];
  });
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
  return joinWorkflows(groups);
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
 * Agents for a new conversation: every ready one, or the ones that are set up when none is ready. Nobody when only
 * linked AIs are there and the app may take none of them by itself.
 */
export function selectDefaultAgentsFromHealth(providers: ProviderHealth[]): ProviderId[] {
  const byItself = listByItself(providers);
  if (byItself.some(isBuiltIn)) return byItself;
  const four = listAvailableAgents(providers).filter(isBuiltIn);
  if (four.length > 0) return four;
  return linkedOnes(idsOf(providers)).length > 0 ? byItself : [...USUAL_AGENTS];
}

/** Whether a message is the app's own sentence, such as `Grok is at its limit until 9:52 PM.` */
const saysNotReady = (agent: ProviderId, message: string): boolean =>
  NOT_READY_REASONS.some((why) => message.startsWith(describeNotReady({ agent, why })));

/** What the app says of a linked AI itself, where the headline and the hint say the same. */
const SAID_ALREADY = /^(?:.+ (?:did not accept the key\. Enter a new one|wants a key\. Enter it) on your Mac: npm run ais\.?|There is no credit left at .+?\. Top it up there\.)\s*/;
const HINTED_BELOW = / Choose another one on your Mac\.$/;

function onlyNew(detail: string, headline: string): string | null {
  const rest = detail.startsWith(headline) ? detail.slice(headline.length) : detail.replace(SAID_ALREADY, '').replace(HINTED_BELOW, '');
  return rest.trim() || null;
}

/** What an agent's program said about a failure. The app's own words are in the headline and the hint already. */
export function failureDetail(
  message: Pick<MessageRecord, 'agentId' | 'errorCode' | 'errorDetail'>,
): string | null {
  const detail = plainDetail(message.errorDetail);
  if (!detail || message.errorCode === 'CIRCUIT_OPEN') return null;
  if (message.errorCode === 'ACCESS_LOWERED' && detail.includes(' was stopped, because ')) return null;
  if (!message.agentId) return detail;
  if (saysNotReady(message.agentId, detail)) return null;
  return isBuiltIn(message.agentId) ? detail : onlyNew(detail, describeFailure(message.errorCode, agentName(message.agentId), true));
}

/** What went wrong, in a sentence for people. The details follow it. */
export function describeFailure(code: string | null | undefined, name = 'The agent', isLinked = false): string {
  switch (code) {
    case 'AI_AWAY':
      return `${name} does not answer right now.`;
    case 'AI_NOT_LINKED':
      return `${name} is not linked any more, or it is switched off.`;
    case 'CLI_NOT_FOUND':
      return `${name} was not found on your Mac.`;
    case 'CLI_AUTH_EXPIRED':
      return `${name} needs you to log in again.`;
    case 'API_KEY_MISSING':
    case 'API_AUTH_INVALID':
      return `The API key for ${name} is missing or was refused.`;
    case 'CLI_SUBSCRIPTION_CAP':
    case 'API_QUOTA_EXCEEDED':
      return isLinked ? `${name} has no credit left.` : `${name} has reached its usage limit.`;
    case 'API_RATE_LIMITED':
      return `${name} is getting too many requests right now.`;
    case 'CLI_TIMEOUT_WALL':
    case 'CLI_TIMEOUT_STALL':
      return `${name} took too long.`;
    case 'CLI_MODEL_UNAVAILABLE':
      return `${name} does not know the chosen model.`;
    case 'MODEL_NO_ANSWER':
      return `${name} stopped without an answer.`;
    case 'ACCESS_LOWERED':
      // Of a linked AI it can be the AI itself that was switched off or removed.
      if (isLinked) return `${name} was stopped, because something was switched off or changed.`;
      return `${name} was stopped, because something it was using was switched off or is not there any more.`;
    case 'MACHINE_ENDED':
      return `${name} had to stop.`;
    case 'CIRCUIT_OPEN':
    case 'PROVIDER_UNAVAILABLE':
      return `${name} is not ready right now.`;
    case 'BUDGET_EXCEEDED':
      return 'Your spending limit is reached.';
    case 'CONTEXT_BUDGET_EXCEEDED':
      return isLinked ? `This is too long for ${name}.` : `${name} could not answer.`;
    default:
      return `${name} could not answer.`;
  }
}
