import type { CSSProperties } from 'react';
import {
  inOrder,
  isAgentId,
  type MessageRecord,
  type ProviderId,
  type RelayStepConfig,
  type RunMode,
  type RunRecord,
  type ThreadSummary,
  type WorkItemRecord,
} from '../../shared/types.js';
import { readExtras } from '../../shared/run-extras.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName, nameAgents } from '../../shared/wording.js';
import {
  gotPlace,
  measureWork,
  waitedMs,
  workKindOf,
  workStart,
  type ActiveRun,
  type ActiveStep,
  type AskedOwner,
  type WorkKind,
  type WorkloadOverview,
} from '../../shared/workload.js';
import { describeLatestActivity } from './access.js';
import { ApiClientError } from './api.js';
import {
  MODE_LABELS,
  NEXT_WORDS,
  describeQueued,
  formatClock,
  isRunActive,
  joinNames,
  type TeamAgentLiveStatus,
} from './format.js';
import { stageWords, type AnswerNotes } from './linked.js';
import { countWords, visibleText } from './readable.js';
import { describeJob } from './saved-teams.js';
import { buildTeamSections } from './team.js';
import type { MessageHere } from './tool-calls.js';
import { highestWarning, toPercent } from './usage.js';

/** One thing an agent did in a run. */
export interface WorkStep {
  /** The message it wrote. */
  id: string;
  agentId: ProviderId;
  kind: WorkKind;
  /** Title of the part or the role in a relay, when there is one. */
  title: string | null;
  workItemId: string | null;
  /** When its agent began to work, or to wait for a free place when it has none. */
  start: number;
  /** Null while it goes on, and when a restart cut it off at an unknown moment. */
  end: number | null;
  /** `queued`: it could start, but too many agents are at work. */
  state: 'queued' | 'working' | 'done' | 'failed' | 'stopped';
  words: number;
  /** While it goes on: what the owner was asked in it. An agent that waits for a yes does not work. */
  asked: readonly AskedOwner[];
  message: MessageRecord;
}

/** Points at what an agent did in a run. Without a message: at what it does now or does next. */
export interface StepRef {
  runId: string;
  agentId: ProviderId;
  messageId: string | null;
}

/**
 * Sizes for work.css. React sets them through the style object of the element, which the page's
 * content policy allows; a `style` attribute in the markup would be blocked.
 */
export function cssVars(values: Record<string, number>): CSSProperties {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [`--${name}`, Number(value.toFixed(4))]),
  ) as CSSProperties;
}

/** Finished messages keep their identity, so their words are counted once. */
const wordCache = new WeakMap<MessageRecord, number>();

function wordsOf(message: MessageRecord): number {
  let words = wordCache.get(message);
  if (words === undefined) {
    words = countWords(visibleText(message));
    wordCache.set(message, words);
  }
  return words;
}

/** The steps of a run in the order they started. */
export function buildRunSteps(
  run: RunRecord,
  messages: MessageHere[],
  workItems: WorkItemRecord[] = [],
): WorkStep[] {
  const runItems = workItems.filter((item) => item.runId === run.id);
  const partOf = new Map(
    buildTeamSections(runItems, messages).sections.flatMap((section) =>
      section.drafts.map((draft) => [draft.id, section] as const),
    ),
  );
  return messages
    .flatMap((message): WorkStep[] => {
      const kind = workKindOf(message.kind);
      if (!isAgentId(message.agentId) || !kind) return [];
      // An answer that was copied from an earlier run took no time here.
      if (message.status === 'completed' && message.latencyMs === null) return [];
      const streaming = message.status === 'streaming';
      const placed = gotPlace(message);
      const start = workStart(message);
      const part = partOf.get(message.id);
      return [
        {
          id: message.id,
          agentId: message.agentId,
          kind,
          title: part?.title ?? (run.mode === 'relay' ? message.stepRoleLabel : null),
          workItemId: part?.id ?? null,
          start,
          end: streaming || message.latencyMs === null ? null : start + message.latencyMs,
          state: streaming
            ? placed
              ? 'working'
              : 'queued'
            : message.status === 'completed'
              ? 'done'
              : message.status === 'error'
                ? 'failed'
                : 'stopped',
          words: wordsOf(message),
          asked: message.asked ?? [],
          message,
        },
      ];
    })
    .sort((a, b) => a.start - b.start);
}

export const goesOn = (step: Pick<WorkStep, 'state'>) =>
  step.state === 'working' || step.state === 'queued';

/** What an agent does now: a step it works on, or else one that waits for a free place. */
export const findOngoing = <T extends { state: string }>(steps: readonly T[]): T | undefined =>
  steps.find((s) => s.state === 'working') ?? steps.find((s) => s.state === 'queued');

/** The steps an agent worked on. In the others it waits for a free place, or never got one. */
export const listBegun = (steps: readonly WorkStep[]) => steps.filter((s) => gotPlace(s.message));

/** Until when a step reaches on the time line. What it waited for a yes is left out, as when it is done. */
export function endOf(step: WorkStep, now: number): number {
  return goesOn(step) ? Math.max(step.start, now - waitedMs(step.asked, now)) : (step.end ?? step.start);
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

interface KindWords {
  /** Fits on a bar. */
  short: string;
  /** While it goes on. */
  doing: string;
  /** When it is done, as part of a sentence. */
  did: string;
  /** What kind of work it is, for a list of times. */
  name: string;
}

const KIND_WORDS: Record<WorkKind, KindWords> = {
  answer: { short: 'Answer', doing: 'Answering', did: 'answered', name: 'answering' },
  plan: { short: 'Plan', doing: 'Making the plan', did: 'made the plan', name: 'planning' },
  part: { short: 'Write', doing: 'Writing', did: 'wrote', name: 'writing' },
  question: {
    short: 'Help',
    doing: 'Answering a teammate',
    did: 'answered a teammate',
    name: 'helping teammates',
  },
  review: {
    short: 'Check',
    doing: "Checking the others' work",
    did: "checked the others' work",
    name: 'checking',
  },
  revision: { short: 'Fix', doing: 'Fixing', did: 'fixed', name: 'fixing' },
  merge: {
    short: 'Final',
    doing: 'Writing the final answer',
    did: 'wrote the final answer',
    name: 'final answers',
  },
};

const DRAFT_WORDS: KindWords = {
  short: 'Draft',
  doing: 'Writing a draft',
  did: 'wrote a draft',
  name: 'writing drafts',
};

export function kindWords(kind: WorkKind, mode?: RunMode): KindWords {
  return kind === 'answer' && mode === 'council' ? DRAFT_WORDS : KIND_WORDS[kind];
}

type Described = { kind: WorkKind; title: string | null };

const withTitle = (words: string, step: Described) =>
  step.title ? `${words} “${step.title}”` : step.kind === 'part' ? `${words} its part` : words;

/** `Writing “Budget”`, or that it waits for a free place or for the owner */
export function describeDoing(step: Described & { state?: string; waitsForYes?: boolean; agentId?: ProviderId }, mode?: RunMode): string {
  if (step.state === 'queued') return describeQueued(step);
  const doing = withTitle(kindWords(step.kind, mode).doing, step);
  return step.waitsForYes ? `${doing} · Waits for your yes` : doing;
}

/** `Next: “Marketing”. Waits for Claude (“Budget”)` */
export function describeNext(step: Pick<ActiveStep, 'kind' | 'title' | 'waitsFor'>): string {
  const what = step.title ? `“${step.title}”` : (NEXT_WORDS[step.kind] ?? 'its part');
  if (step.waitsFor.length === 0) return `Next: ${what}`;
  const whom = step.waitsFor.map(
    ({ agentId, title }) => agentName(agentId) + (title ? ` (“${title}”)` : ''),
  );
  return `Next: ${what}. Waits for ${joinNames(whom)}`;
}

/** Label of a bar: what the agent did, in one short word. In a relay the owner chose the words. */
export function barLabel(step: Described, mode: RunMode): string {
  return mode === 'relay' && step.title ? step.title : kindWords(step.kind, mode).short;
}

export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Who went on with a part that was taken from an agent while it wrote. */
function takerOf(step: WorkStep, all: readonly WorkStep[]): ProviderId | undefined {
  if (step.state !== 'stopped' || !step.workItemId) return undefined;
  return all.find(
    (s) =>
      s.workItemId === step.workItemId && s.agentId !== step.agentId && s.start >= step.start,
  )?.agentId;
}

/**
 * One sentence on what an agent did in a run: `Made the plan and wrote “Budget”`. With the steps of
 * the others it also knows who took a part over.
 */
export function describeWork(
  steps: readonly WorkStep[],
  mode: RunMode,
  all: readonly WorkStep[] = [],
): string {
  const did = steps
    .filter((s) => s.state === 'done')
    .map((s) => withTitle(kindWords(s.kind, mode).did, s));
  const parts = [...new Set(did)];
  const unfinished = steps.filter((s) => s.state === 'failed' || s.state === 'stopped');
  const worked = (step: WorkStep) =>
    steps.some((s) => s.state === 'done' && s.kind === step.kind && s.title === step.title);
  const open = unfinished.filter((s) => !worked(s));
  for (const step of open) {
    const taker = takerOf(step, all);
    if (taker) parts.push(`passed “${step.title}” to ${agentName(taker)}`);
  }
  const missed = [
    ...new Set(
      open
        .filter((s) => !takerOf(s, all))
        .map((s) => withTitle(kindWords(s.kind, mode).name, s)),
    ),
  ];
  if (missed.length > 0) parts.push(`did not finish ${joinNames(missed)}`);
  const tries = unfinished.filter(worked).length;
  const after =
    tries === 0 ? '' : ` after ${tries === 1 ? 'a try' : `${tries} tries`} that did not work`;
  return parts.length === 0 ? 'Did nothing here' : capital(joinNames(parts)) + after;
}

/** `42 s`, `3 min 5 s`, `12 min`, `2 h 14 min` */
export function formatSpan(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return ms > 0 ? 'under 1 s' : '0 s';
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 600) {
    const rest = seconds % 60;
    return `${Math.floor(seconds / 60)} min${rest > 0 ? ` ${rest} s` : ''}`;
  }
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest > 0 ? ` ${rest} min` : ''}`;
}

/** Keeps a number and its unit on one line, for narrow places. */
export const keepUnits = (text: string) => text.replaceAll(/(\d) /g, '$1\u00a0');

/** How long a step took. After a restart in the middle of it nobody knows. */
export function describeLength(step: WorkStep, now: number): string {
  if (!goesOn(step) && !gotPlace(step.message)) return 'Did not start';
  if (step.end === null && !goesOn(step)) return 'Not known';
  return formatSpan(endOf(step, now) - step.start);
}

export function formatCount(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------
// The time line
// ---------------------------------------------------------------------------

export interface TimeScale {
  /** Where a moment is, from 0 to 1. */
  at: (ms: number) => number;
  ticks: Array<{ at: number; ms: number }>;
  /** Long stretches in which nobody worked. They are drawn short. */
  pauses: Array<{ at: number; ms: number }>;
  /** How long the run took so far, without those pauses. */
  lengthMs: number;
}

const NICE_SECONDS = [
  5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400,
  7200, 10_800, 14_400, 21_600, 43_200, 86_400,
];

const TICK_SECONDS = [
  5, 10, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 14_400, 28_800,
];

const PAUSE_WIDTH = 0.05;
const SHORTEST_PAUSE_MS = 20_000;

function mergeSpans(spans: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/**
 * Fits a run into the width of a time line. While it goes on, the line ends at a round time a bit
 * later, so the bars grow and do not all shrink every second. When nobody worked for long, such as
 * between a run and a retry on the next day, that pause is cut out.
 */
export function buildTimeScale(
  steps: readonly WorkStep[],
  opts: { start: number; now: number; live: boolean },
): TimeScale {
  const spans = steps.map((s): [number, number] => [s.start, endOf(s, opts.now)]);
  const start = Math.min(opts.start, ...spans.map(([from]) => from));
  const edges = [start, ...(opts.live ? [opts.now] : [])].map((ms): [number, number] => [ms, ms]);
  const busy = mergeSpans([...edges, ...spans]);
  const worked = busy.reduce((ms, [from, to]) => ms + to - from, 0);
  const longest = Math.max(SHORTEST_PAUSE_MS, worked * 0.3);

  const cuts = busy.slice(1).flatMap(([from], i) => {
    const before = busy[i]![1];
    return from - before > longest ? [{ from: before, to: from }] : [];
  });
  const end = busy.at(-1)![1];
  const kept = end - start - cuts.reduce((ms, cut) => ms + cut.to - cut.from, 0);
  const total = Math.max(1000, opts.live ? niceLength(kept) : kept);
  const scale = (1 - PAUSE_WIDTH * cuts.length) / total;

  const at = (ms: number): number => {
    let position = 0;
    let from = start;
    for (const cut of cuts) {
      if (ms <= cut.from) break;
      position += (cut.from - from) * scale;
      position += PAUSE_WIDTH * Math.min(1, (ms - cut.from) / (cut.to - cut.from));
      from = cut.to;
      if (ms < cut.to) return position;
    }
    return Math.min(1, Math.max(0, position + (ms - from) * scale));
  };

  const firstCut = cuts[0]?.from ?? Infinity;
  const step = (TICK_SECONDS.find((s) => total / (s * 1000) <= 4.5) ?? 86_400) * 1000;
  const ticks: TimeScale['ticks'] = [];
  for (let ms = 0; ms <= total && start + ms <= firstCut; ms += step) {
    ticks.push({ at: at(start + ms), ms });
  }
  return {
    at,
    ticks,
    pauses: cuts.map((cut) => ({ at: at(cut.from) + PAUSE_WIDTH / 2, ms: cut.to - cut.from })),
    lengthMs: kept,
  };
}

function niceLength(ms: number): number {
  const seconds = ms / 1000;
  const nice = NICE_SECONDS.find((s) => s >= seconds * 1.02);
  return nice ? nice * 1000 : Math.ceil(seconds / 86_400) * 86_400_000;
}

/** Steps of one agent that ran at the same time go on lines of their own. */
export function stackSteps(steps: readonly WorkStep[], now: number): WorkStep[][] {
  const lines: WorkStep[][] = [];
  for (const step of steps) {
    const line = lines.find((l) => endOf(l.at(-1)!, now) <= step.start);
    if (line) line.push(step);
    else lines.push([step]);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// How much
// ---------------------------------------------------------------------------

export const MEASURES = ['time', 'text', 'steps'] as const;
export type Measure = (typeof MEASURES)[number];

export interface AgentAmount {
  agentId: ProviderId;
  workingMs: number;
  words: number;
  steps: number;
}

export function valueOf(amount: AgentAmount, measure: Measure): number {
  if (measure === 'time') return amount.workingMs;
  return measure === 'text' ? amount.words : amount.steps;
}

export function formatAmount(value: number, measure: Measure): string {
  if (measure === 'time') return formatSpan(value);
  return formatCount(value, measure === 'text' ? 'word' : 'step');
}

export function measureRun(
  steps: readonly WorkStep[],
  agents: readonly ProviderId[],
  now: number,
): AgentAmount[] {
  return agents.map((agentId) => {
    const own = listBegun(steps).filter((s) => s.agentId === agentId);
    const spans = own.map((s) => ({ kind: s.kind, start: s.start, end: endOf(s, now) }));
    return {
      agentId,
      workingMs: measureWork(spans).workingMs,
      words: own.reduce((n, s) => n + s.words, 0),
      steps: own.filter((s) => s.state !== 'working').length,
    };
  });
}

const ONLY_ONE: Record<Measure, string> = {
  time: 'worked here',
  text: 'wrote something',
  steps: 'finished a step',
};

const OF_WHAT: Record<Measure, string> = {
  time: 'of the working time',
  text: 'of the text',
  steps: 'of the steps',
};

/** The picture in one sentence. */
export function describeAmounts(amounts: readonly AgentAmount[], measure: Measure): string | null {
  const active = amounts.filter((a) => valueOf(a, measure) > 0);
  const total = active.reduce((n, a) => n + valueOf(a, measure), 0);
  if (total === 0) return null;
  const ranked = [...active].sort((a, b) => valueOf(b, measure) - valueOf(a, measure));
  const top = ranked[0]!;
  const name = agentName(top.agentId);
  if (ranked.length === 1) return `Only ${name} ${ONLY_ONE[measure]}.`;
  if (valueOf(ranked.at(-1)!, measure) >= valueOf(top, measure) * 0.9) {
    return ranked.length === 2 ? 'Both did about the same.' : 'All did about the same.';
  }
  const share = Math.round((valueOf(top, measure) / total) * 100);
  return `${name} did the most: ${share}% ${OF_WHAT[measure]}.`;
}

export interface WorkRow {
  agentId: ProviderId;
  role: string | null;
  status: TeamAgentLiveStatus | null;
  /** What the agent does or did, as a sentence. */
  text: string;
  detail: string | null;
  time: string | null;
}

const STATUS_OF_STEP: Record<WorkStep['state'], TeamAgentLiveStatus> = {
  queued: 'waiting',
  working: 'streaming',
  done: 'done',
  failed: 'error',
  stopped: 'stopped',
};

/** What each agent of a run does or did, for every kind of run. */
export function describeRows(
  run: RunRecord,
  steps: readonly WorkStep[],
  opts: { live: boolean; now: number; notes?: AnswerNotes },
): WorkRow[] {
  const through = steps.filter((s) => s.state === 'done' || goesOn(s)).length;
  const planned =
    run.mode === 'relay' && isRunActive(run.status) ? readRelay(run).slice(through) : [];
  const isStep = (readExtras(run)?.partOf?.of ?? 1) > 1;
  return agentsOfRun(run, steps).map((agentId) => {
    const own = steps.filter((s) => s.agentId === agentId);
    const base = { agentId, role: describeJob(run, agentId), detail: null, time: null };
    const next = planned.find((s) => s.agentId === agentId);
    const nextText = `Next: “${next?.role}”`;
    if (!opts.live) {
      const text = next && own.length === 0 ? nextText : describeWork(own, run.mode, steps);
      return { ...base, status: null, text };
    }
    const ongoing = findOngoing(own);
    if (ongoing) {
      const row = { ...base, status: STATUS_OF_STEP[ongoing.state], text: describeDoing(ongoing, run.mode) };
      if (ongoing.state === 'queued') return row;
      const stage = opts.notes?.[ongoing.id]?.stage;
      return {
        ...row,
        detail:
          describeLatestActivity(ongoing.message) ??
          (ongoing.words > 0 ? formatCount(ongoing.words, 'word') : stage ? stageWords(stage, ongoing.message.kind, isStep) : 'Thinking'),
        time: formatClock(endOf(ongoing, opts.now) - ongoing.start),
      };
    }
    if (next) return { ...base, status: 'waiting', text: nextText };
    const latest = own.at(-1);
    if (!latest) return { ...base, status: 'waiting', text: 'Waits for its turn' };
    return { ...base, status: STATUS_OF_STEP[latest.state], text: describeWork(own, run.mode, steps) };
  });
}

/** The parts of a row's agent that come after the one it is at. */
export function describeLater(titles: readonly string[]): string | null {
  if (titles.length === 0) return null;
  return titles.length === 1 ? `then “${titles[0]}”` : `then ${titles.length} more parts`;
}

export function describeProgress(words: number): string {
  return words > 0 ? `${formatCount(words, 'word')} so far` : 'Thinking';
}

function readRelay(run: RunRecord): RelayStepConfig[] {
  const steps = run.configSnapshot?.relayConfig;
  return Array.isArray(steps) ? (steps as RelayStepConfig[]) : [];
}

/** Agents in their usual order that belong in a run's picture. */
export function agentsOfRun(run: RunRecord, steps: readonly WorkStep[]): ProviderId[] {
  const ids = new Set<ProviderId>(steps.map((s) => s.agentId));
  if (isRunActive(run.status)) for (const id of run.selectedAgents) ids.add(id);
  return inOrder(ids);
}

// ---------------------------------------------------------------------------
// The work screen
// ---------------------------------------------------------------------------

/** Agents that are answering in the open conversation. One that waits for a free place is not. */
export function countWorking(messages: readonly MessageRecord[]): number {
  return new Set(
    messages.flatMap((m) =>
      m.status === 'streaming' && m.agentId && gotPlace(m) ? [m.agentId] : [],
    ),
  ).size;
}

/**
 * What goes on in the other conversations. One that waits for the owner matters more than work, and
 * work more than agents that all wait for a free place (`queued`).
 */
export function describeWorkElsewhere(
  threads: ReadonlyArray<Pick<ThreadSummary, 'id' | 'activeRunStatus'>>,
  openThreadId: string | null,
): 'working' | 'queued' | 'waiting' | null {
  const others = threads.filter((t) => t.id !== openThreadId).map((t) => t.activeRunStatus);
  if (others.some((s) => s === 'waiting_steer' || s === 'paused_on_error')) return 'waiting';
  const active = others.filter(isRunActive);
  if (active.length === 0) return null;
  return active.every((s) => s === 'queued') ? 'queued' : 'working';
}

/** Changes when a step gets its place or ends or a part gets another owner, not with every word. */
export function describeChange(
  messages: readonly MessageRecord[],
  workItems: readonly WorkItemRecord[],
): string {
  return [
    ...messages.flatMap((m) => (m.agentId ? [`${m.id}:${m.status}:${gotPlace(m)}`] : [])),
    ...workItems.map((w) => `${w.id}:${w.owner}:${w.status}`),
  ].join();
}

/** `Team`, with the name of a saved one before it, and what the run waits for when it needs the owner. */
export function describeRun(run: ActiveRun): { mode: string; needsYou: string | null } {
  const alone = run.mode === 'parallel' && run.agentCount === 1;
  const asking = [...new Set(run.steps.filter((step) => step.waitsForYes).map((step) => step.agentId))];
  return {
    mode: `${run.team ? `${run.team} · ` : ''}${alone ? 'One agent' : MODE_LABELS[run.mode].label}`,
    needsYou:
      run.status === 'waiting_steer'
        ? 'Waits for you to check the plan'
        : run.status === 'paused_on_error'
          ? 'Waits for you: a step did not finish'
          : asking.length > 0
            ? `${nameAgents(asking)} ${asking.length === 1 ? 'waits' : 'wait'} for your yes`
            : null,
  };
}

/** Runs that wait for the owner come first. */
export function sortRuns(runs: readonly ActiveRun[]): ActiveRun[] {
  const waits = (run: ActiveRun) => Number(describeRun(run).needsYou !== null);
  return [...runs].sort((a, b) => waits(b) - waits(a));
}

/** The kinds of work an agent did, the longest first: `writing 12 min, checking 4 min`. */
export function describeKinds(work: WorkloadOverview['agents'][number]): string {
  return (Object.entries(work.byKind) as Array<[WorkKind, { workingMs: number }]>)
    .filter(([, { workingMs }]) => workingMs >= 500)
    .sort(([, a], [, b]) => b.workingMs - a.workingMs)
    .map(([kind, { workingMs }]) => `${KIND_WORDS[kind].name} ${formatSpan(workingMs)}`)
    .join(', ');
}

const DAY_STEPS_MIN = [1, 2, 5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720];

/** Lines of the chart per day: zero, one in the middle and one above the longest day. */
export function dayAxis(longestMs: number): number[] {
  const minutes = longestMs / 60_000;
  const step = DAY_STEPS_MIN.find((s) => s * 2 >= minutes) ?? Math.ceil(minutes / 2 / 60) * 60;
  return [0, step * 60_000, step * 120_000];
}

/** `Tue 22 Dec` in the phone's own words. The name of the day comes from the Mac's calendar. */
export function formatDay(day: string, style: 'short' | 'date' | 'long' = 'long'): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    ...(style === 'date' ? {} : { weekday: 'short' }),
    ...(style === 'short' ? {} : { day: 'numeric', month: 'short' }),
  });
}

/** Who else could do a part, and what each of them is busy with. */
export interface Helper {
  agentId: ProviderId;
  note: string;
  /** Works on something already, so a new part may have to wait. */
  busy: boolean;
}

export function listHelpers(opts: {
  ready: readonly ProviderId[];
  except: ProviderId;
  active: ReadonlyArray<Described & { agentId: ProviderId; state: string }>;
  usage: UsageOverview | null;
  /** What has to be known before a part goes to a linked AI. */
  whereTo?: (id: ProviderId) => string | null;
}): Helper[] {
  return opts.ready
    .filter((id) => id !== opts.except)
    .map((agentId) => {
      const busy = findOngoing(opts.active.filter((s) => s.agentId === agentId));
      const full = highestWarning(opts.usage, agentId);
      const notes = [busy ? describeDoing(busy) : 'Free now'];
      if (full?.utilization) notes.push(`${toPercent(full.utilization)}% of its limit used`);
      const where = opts.whereTo?.(agentId);
      if (where) notes.push(where);
      return { agentId, note: notes.join(' · '), busy: Boolean(busy) };
    });
}

/** What went wrong when a part was handed over, in words that help. */
export function describeAssignError(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.status === 404) return 'This part is not there any more. Nothing was changed.';
    if (err.status === 409 && err.code.startsWith('HTTP_')) {
      return 'This part cannot be handed over any more. Nothing was changed.';
    }
    // Lost connections, refusals and a spend limit come with words of their own.
    if ([0, 402, 409].includes(err.status)) return err.message;
  }
  return 'Could not hand this over. Try again.';
}
