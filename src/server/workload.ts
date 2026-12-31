import { linkedOnes } from '../shared/linked.js';
import type { RunExtras } from '../shared/run-extras.js';
import { readRunTeam } from '../shared/saved-teams.js';
import {
  PROVIDER_IDS,
  TeamPlanSchema,
  isAgentId,
  isBuiltIn,
  type AgentMap,
  type MessageKind,
  type MessageStatus,
  type ProviderId,
  type RelayStepConfig,
  type RunRecord,
  type RunStatus,
  type WorkItemRecord,
} from '../shared/types.js';
import {
  WORK_MESSAGE_KINDS,
  countWords,
  gotPlace,
  measureWork,
  waitedMs,
  workKindOf,
  workStart,
  type ActiveRun,
  type ActiveStep,
  type AgentJob,
  type AgentWork,
  type AskedOwner,
  type WorkKind,
  type WorkShare,
  type WorkSpan,
  type WorkloadDays,
  type WorkloadOverview,
} from '../shared/workload.js';
import type { Repository } from './db/repo.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATUSES = "('queued', 'running', 'waiting_steer', 'paused_on_error')";

/** A message an agent wrote or is writing. */
export interface AgentStep {
  id: string;
  agentId: string;
  kind: MessageKind;
  status: MessageStatus;
  createdAt: number;
  queuedAt: number | null;
  gotPlaceAt: number | null;
  latencyMs: number | null;
  inputTokens: number;
  outputTokens: number;
  toolUses: number;
  roleLabel: string | null;
  /** False when a restart left it open: nobody works on it any more. */
  runActive: boolean;
}

const STEP_COLUMNS = `
  m.id, m.agent_id AS agentId, m.kind, m.status, m.created_at AS createdAt, m.latency_ms AS latencyMs,
  m.queued_at AS queuedAt, m.got_place_at AS gotPlaceAt,
  COALESCE(m.input_tokens, 0) AS inputTokens, COALESCE(m.output_tokens, 0) AS outputTokens,
  m.step_role_label AS roleLabel,
  CASE WHEN json_valid(m.activity_json) THEN
    (SELECT COUNT(*) FROM json_each(m.activity_json) WHERE json_extract(value, '$.outcome') = 'used')
  ELSE 0 END AS toolUses,
  CASE WHEN m.status = 'streaming' THEN
    EXISTS (SELECT 1 FROM runs r WHERE r.id = m.run_id AND r.status IN ${ACTIVE_STATUSES})
  ELSE 0 END AS runActive`;

type StepScope = { sinceMs: number } | { threadId: string } | { runId: string };

function listSteps(repo: Repository, scope: StepScope): AgentStep[] {
  const [where, value] =
    'sinceMs' in scope
      ? (['m.created_at >= ?', scope.sinceMs] as const)
      : 'threadId' in scope
        ? (['m.thread_id = ?', scope.threadId] as const)
        : (['m.run_id = ?', scope.runId] as const);
  return repo.db
    .all<Omit<AgentStep, 'runActive'> & { runActive: number }>(
      `SELECT ${STEP_COLUMNS} FROM messages m
       WHERE m.role = 'assistant' AND m.agent_id IS NOT NULL AND ${where}
       ORDER BY m.created_at ASC, m.rowid ASC`,
      value,
    )
    .map((row) => ({ ...row, runActive: row.runActive === 1 }));
}

/** What the owner is asked or was asked in a step that goes on, by its message. */
type Asked = ReadonlyMap<string, readonly (AskedOwner & { state: string })[]>;

function listAsked(repo: Repository): Asked {
  const calls = repo.db.all<AskedOwner & { messageId: string; state: string }>(
    `SELECT message_id AS messageId, state, asked_at AS askedAt, until_at AS untilAt, decided_at AS decidedAt, ended_at AS endedAt
     FROM tool_calls WHERE run_id IN (SELECT id FROM runs WHERE status IN ${ACTIVE_STATUSES})`,
  );
  const asked = new Map<string, typeof calls>();
  for (const call of calls) asked.set(call.messageId, [...(asked.get(call.messageId) ?? []), call]);
  return asked;
}

interface MeasuredStep extends AgentStep {
  agentId: ProviderId;
  work: WorkKind;
  start: number;
  end: number;
  running: boolean;
}

/**
 * When a step ran. Its end comes from how long the answer took: `updated_at` also changes when the
 * owner stars an old answer. An answer that was copied from another run took no time and is no step,
 * nor is one whose agent did not get a place yet or never got one. What an agent waited for a yes is no
 * part of how long its answer took, so it does not count while the step goes on either.
 */
function measureStep(step: AgentStep, now: number, asked: Asked): MeasuredStep | null {
  const work = workKindOf(step.kind);
  if (!work || !isAgentId(step.agentId)) return null;
  if (step.status === 'completed' && step.latencyMs === null) return null;
  if (!gotPlace(step)) return null;
  const running = step.status === 'streaming' && step.runActive;
  const start = workStart(step);
  const end = running ? now - waitedMs(asked.get(step.id) ?? [], now) : start + Math.max(0, step.latencyMs ?? 0);
  return {
    ...step,
    agentId: step.agentId,
    work,
    start,
    end: Math.max(start, end),
    running,
  };
}

function clip(steps: readonly MeasuredStep[], from: number, to: number): WorkSpan[] {
  return steps.map((s) => ({
    kind: s.work,
    start: Math.max(s.start, from),
    end: Math.min(s.end, to),
  }));
}

function summarizeAgent(
  agentId: ProviderId,
  steps: readonly MeasuredStep[],
  since: number,
  wordsOf: (step: AgentStep) => number,
): AgentWork {
  const { workingMs, byKind } = measureWork(clip(steps, since, Infinity));
  const finished = steps.filter((s) => !s.running);
  const sum = (pick: (step: MeasuredStep) => number) => steps.reduce((n, s) => n + pick(s), 0);
  const kinds: AgentWork['byKind'] = {};
  for (const { work, running } of steps) {
    const entry = (kinds[work] ??= { steps: 0, workingMs: Math.round(byKind[work] ?? 0) });
    if (!running) entry.steps += 1;
  }
  return {
    agentId,
    steps: finished.length,
    failed: finished.filter((s) => s.status !== 'completed').length,
    workingMs,
    words: sum(wordsOf),
    inputTokens: sum((s) => s.inputTokens),
    outputTokens: sum((s) => s.outputTokens),
    toolUses: sum((s) => s.toolUses),
    byKind: kinds,
  };
}

/** Midnights of the last `days` days, today included, and the one that ends today. */
export function dayStarts(days: number, now: number): number[] {
  const today = new Date(now);
  return Array.from({ length: days + 1 }, (_, i) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + 1 + i).getTime(),
  );
}

function dayName(startMs: number): string {
  const day = new Date(startMs);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

function groupByAgent(steps: readonly MeasuredStep[]): Map<ProviderId, MeasuredStep[]> {
  const groups = new Map<ProviderId, MeasuredStep[]>(PROVIDER_IDS.map((id) => [id, []]));
  for (const step of steps) {
    const own = groups.get(step.agentId);
    if (own) own.push(step);
    else groups.set(step.agentId, [step]);
  }
  return groups;
}

/** Linked AIs bring along how much they should do. `shares` stays a list of the four, as older apps know it. */
export type LinkedWork = AgentWork & Required<Pick<AgentWork, 'share'>>;

export type WorkloadScope = { days: WorkloadDays } | { threadId: string; since: number };

/** How long at least one of them was going on. */
function timeIn(spans: [from: number, to: number][]): number {
  let [sum, until] = [0, 0];
  for (const [from, to] of spans.sort(([a], [b]) => a - b)) {
    sum += Math.max(0, to - Math.max(from, until));
    until = Math.max(until, to);
  }
  return sum;
}

/** Who did what and how much, and who is at work now. */
export class WorkloadService {
  /** Words of finished answers. Their texts do not change, and counting is most of the work. */
  private readonly words = new Map<string, number>();

  constructor(
    private readonly repo: Repository,
    private readonly now: () => number = Date.now,
    /** The agents that there are now, so that a linked AI is in the lists before it did anything. */
    private readonly there: () => readonly ProviderId[] = () => PROVIDER_IDS,
  ) {}

  getOverview(scope: WorkloadScope): WorkloadOverview & { linked?: LinkedWork[] } {
    const now = this.now();
    const starts = 'days' in scope ? dayStarts(scope.days, now) : [];
    const since = 'days' in scope ? starts[0]! : scope.since;
    // A step that began the evening before may reach into the period.
    const rows = listSteps(this.repo, 'days' in scope ? { sinceMs: since - DAY_MS } : scope);
    const asked = listAsked(this.repo);
    const steps = rows
      .flatMap((row) => measureStep(row, now, asked) ?? [])
      .filter((s) => s.end > since || s.start >= since);
    const byAgent = groupByAgent(steps);
    const wordsOf = this.wordCounter(steps);
    const workOf = (id: ProviderId) => summarizeAgent(id, byAgent.get(id) ?? [], since, wordsOf);
    const linked = linkedOnes(new Set([...this.there(), ...byAgent.keys()]));

    return {
      since,
      now: this.listActiveRuns(asked, now),
      agents: PROVIDER_IDS.map(workOf),
      ...(linked.length > 0 ? { linked: linked.map((id) => ({ ...workOf(id), share: this.repo.getWorkShare(id) })) } : {}),
      days: starts.slice(0, -1).map((start, i) => ({
        day: dayName(start),
        workingMs: Object.fromEntries(
          [...PROVIDER_IDS, ...linked].flatMap((id) => {
            const { workingMs } = measureWork(clip(byAgent.get(id) ?? [], start, starts[i + 1]!));
            return workingMs > 0 ? [[id, workingMs]] : [];
          }),
        ),
      })),
      shares: this.getShares(),
    };
  }

  /** What one AI did lately, newest first. The same steps count as in the overview. */
  listJobs(agent: ProviderId, limit: number): AgentJob[] {
    const now = this.now();
    const asked = listAsked(this.repo);
    type JobRow = AgentStep & { threadId: string; threadTitle: string; modelId: string | null; partJson: string | null; machineJson: string };
    return this.repo.db
      .all<JobRow>(
        `SELECT ${STEP_COLUMNS}, m.thread_id AS threadId, t.title AS threadTitle, m.model_id AS modelId,
           json_extract(r.config_snapshot, '$.extras.partOf') AS partJson,
           (SELECT json_group_array(json_array(s.started_at, s.ended_at)) FROM machine_steps s
             WHERE s.message_id = m.id AND s.ended_at IS NOT NULL) AS machineJson
         FROM messages m JOIN threads t ON t.id = m.thread_id LEFT JOIN runs r ON r.id = m.run_id
         WHERE m.role = 'assistant' AND m.agent_id = ? AND m.kind IN (SELECT value FROM json_each(?))
           AND NOT (m.status = 'completed' AND m.latency_ms IS NULL) AND (m.queued_at IS NULL OR m.got_place_at IS NOT NULL)
         ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
        agent,
        JSON.stringify(WORK_MESSAGE_KINDS),
        limit,
      )
      .flatMap((row) => {
        const step = measureStep({ ...row, runActive: Boolean(row.runActive) }, now, asked);
        if (!step) return [];
        const { threadId, threadTitle, modelId } = row;
        const machineMs = timeIn(JSON.parse(row.machineJson) as [number, number][]);
        return {
          messageId: step.id,
          threadId,
          threadTitle,
          kind: step.work,
          // A restart left it open.
          status: step.status === 'streaming' && !step.running ? 'interrupted' : step.status,
          startedAt: step.start,
          workingMs: step.end - step.start,
          ...(machineMs > 0 ? { machineMs } : {}),
          modelId,
          byItself: titleOfWhatRanAlone(JSON.parse(row.partJson ?? 'null') as RunExtras['partOf'] | null),
        };
      });
  }

  getShares(): AgentMap<WorkShare> {
    return Object.fromEntries(
      PROVIDER_IDS.map((id) => [id, this.repo.getWorkShare(id)]),
    ) as AgentMap<WorkShare>;
  }

  setShare(provider: ProviderId, share: WorkShare): AgentMap<WorkShare> {
    this.repo.setWorkShare(provider, share);
    return { ...this.getShares(), [provider]: share };
  }

  private listActiveRuns(asked: Asked, now: number): ActiveRun[] {
    return this.repo.db
      .all<{ id: string; title: string }>(
        `SELECT runs.id, threads.title FROM runs JOIN threads ON threads.id = runs.thread_id
         WHERE runs.status IN ${ACTIVE_STATUSES} ORDER BY runs.started_at ASC`,
      )
      .flatMap(({ id, title }) => {
        const run = this.repo.getRun(id);
        if (!run) return [];
        return [
          {
            runId: id,
            threadId: run.threadId,
            threadTitle: title,
            mode: run.mode,
            team: readRunTeam(run)?.name,
            agentCount: run.selectedAgents.length,
            status: run.status as RunStatus,
            startedAt: run.startedAt,
            ...apartFromLinked(
              describeActiveSteps(
                run,
                listSteps(this.repo, { runId: id }),
                this.repo.listWorkItemsByRun(id),
                asked,
                now,
              ),
            ),
          },
        ];
      });
  }

  private wordCounter(steps: readonly MeasuredStep[]): (step: AgentStep) => number {
    const read = this.repo.db.db.prepare('SELECT content FROM messages WHERE id = ?');
    if (this.words.size > 50_000) this.words.clear();
    const counted = new Map<string, number>();
    for (const { id, running } of steps) {
      let words = this.words.get(id);
      if (words === undefined) {
        words = countWords((read.get(id) as { content: string } | undefined)?.content ?? '');
        if (!running) this.words.set(id, words);
      }
      counted.set(id, words);
    }
    return (step) => counted.get(step.id) ?? 0;
  }
}

/** Nobody was there for a scheduled task, nor for the parts of a workflow after the one that the owner started. */
const titleOfWhatRanAlone = (part: RunExtras['partOf'] | null): string | null =>
  part && (part.task || part.part > 1) ? part.title : null;

/** An older app knows only the four, so it does not get what somebody else does. */
function apartFromLinked(all: readonly ActiveStep[]): Pick<ActiveRun, 'steps' | 'linkedSteps'> {
  const isOfFour = (step: ActiveStep) => [step, ...step.waitsFor].every(({ agentId }) => isBuiltIn(agentId));
  const linkedSteps = all.filter((step) => !isOfFour(step));
  return { steps: all.filter(isOfFour), ...(linkedSteps.length > 0 ? { linkedSteps } : {}) };
}

/** What each agent does now in a run that is still going, and what is known to come after it. */
function describeActiveSteps(
  run: RunRecord,
  steps: readonly AgentStep[],
  workItems: readonly WorkItemRecord[],
  asked: Asked,
  now: number,
): ActiveStep[] {
  const working = steps.flatMap((step): ActiveStep[] => {
    const kind = workKindOf(step.kind);
    if (step.status !== 'streaming' || !kind || !isAgentId(step.agentId)) return [];
    const item = workItems.find((w) => w.messageId === step.id);
    const placed = gotPlace(step);
    const questions = asked.get(step.id) ?? [];
    const waited = waitedMs(questions, now);
    return [
      {
        agentId: step.agentId,
        kind,
        title: item?.title ?? (run.mode === 'relay' ? step.roleLabel : null),
        state: placed ? 'working' : 'queued',
        startedAt: placed ? workStart(step) : null,
        ...(questions.some(({ state }) => state === 'waiting') ? { waitsForYes: true } : {}),
        ...(waited > 0 ? { waitedMs: waited } : {}),
        messageId: step.id,
        workItemId: item?.id ?? null,
        waitsFor: [],
      },
    ];
  });
  return [...working, ...describeNextSteps(run, steps, workItems)];
}

function describeNextSteps(
  run: RunRecord,
  steps: readonly AgentStep[],
  workItems: readonly WorkItemRecord[],
): ActiveStep[] {
  const next = (
    step: Pick<ActiveStep, 'agentId' | 'kind' | 'title' | 'waitsFor'> & { workItemId?: string },
  ): ActiveStep => ({
    ...step,
    state: 'waiting',
    startedAt: null,
    messageId: null,
    workItemId: step.workItemId ?? null,
  });

  if (run.mode === 'relay') {
    const chain = (run.configSnapshot.relayConfig as RelayStepConfig[] | undefined) ?? [];
    return chain.slice(Math.max(1, run.currentRound)).map((step, i) => {
      const before = chain[Math.max(1, run.currentRound) + i - 1]!;
      return next({
        agentId: step.agentId,
        kind: 'part',
        title: step.role,
        waitsFor: [{ agentId: before.agentId, title: before.role }],
      });
    });
  }

  if (run.mode === 'council') {
    const moderator = run.moderatorAgent;
    if (!moderator || steps.some((s) => s.kind === 'synthesis')) return [];
    return [next({ agentId: moderator, kind: 'merge', title: null, waitsFor: [] })];
  }

  if (run.mode !== 'collaborate' || workItems.length === 0) return [];
  const isOpen = (item: WorkItemRecord) =>
    item.status === 'pending' || item.status === 'running' || item.status === 'reassigned';
  const inputs = readDependencies(run.planJson);
  const parts = workItems
    .filter((item) => item.status === 'pending' || item.status === 'reassigned')
    .map((item) =>
      next({
        agentId: item.owner,
        kind: 'part',
        title: item.title,
        workItemId: item.id,
        waitsFor: workItems
          .filter((other) => isOpen(other) && inputs.get(item.subtaskId)?.includes(other.subtaskId))
          .map((other) => ({ agentId: other.owner, title: other.title })),
      }),
    );
  const lead = run.moderatorAgent;
  const merging = steps.some((s) => s.kind === 'team_converge' || s.kind === 'reply');
  if (!lead || merging) return parts;
  return [...parts, next({ agentId: lead, kind: 'merge', title: null, waitsFor: [] })];
}

function readDependencies(planJson: string | null): Map<string, string[]> {
  if (!planJson) return new Map();
  try {
    const plan = TeamPlanSchema.parse(JSON.parse(planJson));
    return new Map(plan.subtasks.map((s) => [s.id, s.dependsOn]));
  } catch {
    return new Map();
  }
}
