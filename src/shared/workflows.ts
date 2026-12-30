import { LIBRARY_LIMITS } from './library.js';
import { sayProblem, type LibraryCode } from './library-words.js';
import type { ResultRef, RunCeiling, RunReads } from './run-extras.js';
import { isBuiltIn, type ProviderId, type QualityTier } from './types.js';
import { HIGH_USAGE, type UsageOverview, type UsageWindow } from './usage.js';
import { nameAgents } from './wording.js';

/** Who does a step. Steps count from 1. */
export type Who = 'any' | ProviderId | { not: number[] } | { same: number };

export interface WorkflowStep {
  title: string;
  /** How many do it, each alone. `all`: everybody who is ready, and at least three times. */
  agents: number | 'all';
  who: Who;
  reads: 'conversation' | number[];
  text: string;
  /** Id of a role. Its words are copied in front of `text` when the workflow begins. */
  role?: string;
}

export interface Seat {
  step: number;
  place: number;
  agent: ProviderId;
}

/** Who does what. The numbers in `parts` are places in `seats`; one part is one run. */
export interface Cast {
  seats: Seat[];
  parts: number[][];
}

export interface WorkflowPlan extends Cast {
  title: string;
  question: string;
  steps: WorkflowStep[];
  note: string;
  speed?: QualityTier;
  ceiling: RunCeiling;
  /** The folder that `ceiling` is about. No other one is read. */
  projectId?: string | null;
  /** Set when nobody is there. */
  task?: {
    id: string;
    dueAt: number;
    /** Says which day "today" is. */
    zone?: string;
    before: ResultRef[];
    /** Read along with `before`: texts that no run has written. */
    more?: RunReads['more'];
    endBy: number;
    /** Only these may step in for another agent. */
    who: ProviderId[];
    /** What is left of the questions for one day. Whoever has to step in counts as well. */
    questions?: number;
    /** The user said to do it although little is left of the plans. */
    anyway?: boolean;
  };
}

export type WorkflowState = 'working' | 'stuck' | 'done' | 'gaps' | 'stopped';

/** Why something did not work, and whom it is about. */
export interface WorkflowProblem {
  code: LibraryCode;
  agent?: ProviderId;
  untilMs?: number;
}

export interface WorkflowViewSeat {
  agent: ProviderId;
  runId: string | null;
  insteadOf?: ProviderId;
  /** Why there is no answer from it. */
  problem?: LibraryCode;
}

export interface WorkflowViewStep {
  title: string;
  state: 'next' | 'now' | 'done' | 'failed';
  /** Where it begins, for `{ do: 'from', part }`. */
  part: number;
  seats: WorkflowViewSeat[];
  /** What it had to read and only got in part, by titles. */
  shortened?: string[];
}

export interface WorkflowView {
  id: string;
  title: string;
  state: WorkflowState;
  /** The part it is at, or where it ended. */
  part: number;
  problem: WorkflowProblem | null;
  steps: WorkflowViewStep[];
  /** Every run that worked on it, the oldest first. */
  runIds: string[];
  /** The run with the finished text. */
  resultRunId: string | null;
  /** Finished texts from before the user had it done again, the newest first. */
  earlier?: Array<{ agent: ProviderId; runId: string }>;
  /** Who else could go on where it is stuck. */
  nextAgent: ProviderId | null;
  /** What the user asked, while no run holds it yet. */
  question?: { text: string; askedAt: number };
}

export const WORKFLOW_LIMITS = {
  /** Agents for one step, each alone. */
  agents: 4,
  /** Answers of a whole workflow. */
  answers: 12,
} as const;

/** `all` with fewer agents than this: some of them do it more than once, each time fresh. */
const FEWEST_OF_ALL = 3;

const howMany = (agents: WorkflowStep['agents'], ready: number): number =>
  agents === 'all' ? Math.min(Math.max(ready, FEWEST_OF_ALL), WORKFLOW_LIMITS.agents) : agents;

/** Decides once, before the start, who does what. `ready`: the agents that can answer, best first. */
export function castWorkflow(steps: readonly WorkflowStep[], ready: readonly ProviderId[]): Cast {
  const seats: Seat[] = [];
  if (ready.length === 0) return { seats, parts: [] };
  steps.forEach(({ who, agents }, i) => {
    const from = whoCan(who, seats, ready);
    for (let place = 0; place < howMany(agents, ready.length); place += 1) {
      seats.push({ step: i + 1, place, agent: from[place % from.length]! });
    }
  });
  return { seats, parts: splitIntoParts(steps, seats) };
}

const agentsOf = (seats: readonly Seat[], step: number): ProviderId[] =>
  seats.filter((seat) => seat.step === step).map(({ agent }) => agent);

function whoCan(who: Who, seats: readonly Seat[], ready: readonly ProviderId[]): readonly ProviderId[] {
  if (typeof who === 'string') return who !== 'any' && (ready.includes(who) || !isBuiltIn(who)) ? [who] : ready;
  if ('same' in who) return agentsOf(seats, who.same);
  const authors = who.not.flatMap((step) => agentsOf(seats, step));
  const others = ready.filter((agent) => !authors.includes(agent));
  // Everybody has had a part in it. The first has the most to do already, so the second goes on.
  return others.length > 0 ? others : [...ready.slice(1), ready[0]!];
}

/**
 * After this part it is known who really did the steps so far. Whoever should not have done one, or
 * should be the same as there, is chosen again for the steps that have not begun. Null when nobody
 * changes. `ready`: the agents that can answer, best first.
 */
export function castLater(
  { seats, parts, steps }: Pick<WorkflowPlan, 'seats' | 'parts' | 'steps'>,
  part: number,
  answered: readonly Seat[],
  ready: readonly ProviderId[],
): Cast | null {
  const begun = parts.slice(0, part);
  const count = begun.flat().length;
  const lastBegun = seats[count - 1]?.step ?? 0;
  const cast = [...answered];
  const later = seats.slice(count).map((seat) => {
    const agent = seat.step > lastBegun ? chooseAgain(steps[seat.step - 1]!.who, seat, seats, cast, ready) : seat.agent;
    cast.push({ ...seat, agent });
    return { ...seat, agent };
  });
  if (later.every(({ agent }, i) => agent === seats[count + i]!.agent)) return null;
  const laterParts = splitIntoParts(steps, later).map((places) => places.map((i) => count + i));
  return { seats: [...seats.slice(0, count), ...later], parts: [...begun, ...laterParts] };
}

function chooseAgain(
  who: Who,
  seat: Seat,
  planned: readonly Seat[],
  cast: readonly Seat[],
  ready: readonly ProviderId[],
): ProviderId {
  if (typeof who === 'string') return seat.agent;
  if ('same' in who) {
    const authors = agentsOf(cast, who.same);
    return authors[seat.place % authors.length] ?? seat.agent;
  }
  const authorsIn = (all: readonly Seat[]) => who.not.flatMap((step) => agentsOf(all, step));
  const authors = authorsIn(cast);
  // With too few agents it was meant to be one of them from the start.
  if (!authors.includes(seat.agent) || authorsIn(planned).includes(seat.agent)) return seat.agent;
  const others = ready.filter((agent) => !authors.includes(agent));
  const beside = agentsOf(cast, seat.step);
  return others.find((agent) => !beside.includes(agent)) ?? others[0] ?? seat.agent;
}

/** Neighbours go into one run when they read the same and each has an agent of its own. */
function splitIntoParts(steps: readonly WorkflowStep[], seats: readonly Seat[]): number[][] {
  const parts: number[][] = [];
  const readsOf = (seat: Seat) => JSON.stringify(steps[seat.step - 1]!.reads);
  seats.forEach((seat, i) => {
    const part = parts.at(-1);
    const fits = part?.every((j) => seats[j]!.agent !== seat.agent && readsOf(seats[j]!) === readsOf(seat));
    if (part && fits) part.push(i);
    else parts.push([i]);
  });
  return parts;
}

/** Whether one of these limits is more than 85% used. */
export const isNearlyUsedUp = (windows: readonly UsageWindow[], now = Date.now()): boolean =>
  windows.some((one) => (one.utilization ?? 0) > HIGH_USAGE && (one.resetsAtMs === null || one.resetsAtMs > now));

/** Best first. Whoever has used most of a limit comes last. */
export function orderAgents(
  prefer: readonly ProviderId[],
  able: readonly ProviderId[],
  usage: UsageOverview,
): ProviderId[] {
  const hasRoom = (agent: ProviderId) =>
    !isNearlyUsedUp(usage.providers.find(({ provider }) => provider === agent)?.windows ?? []);
  const inOrder = [...prefer.filter((agent) => able.includes(agent)), ...able.filter((agent) => !prefer.includes(agent))];
  return [...inOrder.filter(hasRoom), ...inOrder.filter((agent) => !hasRoom(agent))];
}

/** Why too few agents can answer for this workflow to be worth its questions, or null. */
export function tooFewAgents(
  { title, minAgents = 1 }: { title: string; minAgents?: number },
  ready: readonly ProviderId[],
): string | null {
  if (ready.length === 0) return sayProblem('nobody_ready');
  if (ready.length >= minAgents) return null;
  return sayProblem('too_few_agents', { title, need: `${minAgents} agents`, agent: nameAgents(ready) });
}

/** What is wrong with the steps, in the words of the app, or null. */
export function workflowProblem(steps: readonly WorkflowStep[]): string | null {
  const { agents: maxAgents, answers: maxAnswers } = WORKFLOW_LIMITS;
  if (steps.length === 0) return 'A workflow needs at least one step.';
  if (steps.length > LIBRARY_LIMITS.steps) return `A workflow can have ${LIBRARY_LIMITS.steps} steps.`;
  if (steps.some((step, i) => stepsNamed(step).some((other) => other < 1 || other > i))) return sayProblem('step_order');
  if (steps.some(({ agents }) => agents !== 'all' && (agents < 1 || agents > maxAgents))) {
    return `A step can have ${maxAgents} agents.`;
  }
  const answers = steps.reduce((sum, { agents }) => sum + howMany(agents, maxAgents), 0);
  return answers > maxAnswers ? `A workflow can ask for ${maxAnswers} answers. Take a step or an agent away.` : null;
}

/** The other steps that a step needs. */
function stepsNamed({ who, reads }: WorkflowStep): number[] {
  const others = typeof who === 'string' ? [] : 'same' in who ? [who.same] : who.not;
  return [...others, ...(reads === 'conversation' ? [] : reads)];
}
