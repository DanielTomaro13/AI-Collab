import type { UsageOverview } from './usage.js';
import type { ResultRef, RunCeiling, RunReads } from './run-extras.js';
import type { ProviderId, QualityTier } from './types.js';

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
  /** Set when nobody is there. */
  task?: {
    id: string;
    dueAt: number;
    before: ResultRef[];
    endBy: number;
    /** Only these may step in for another agent. */
    who: ProviderId[];
    /** Where "today" is, for `partOf.task.zone`. */
    zone?: string;
    /** What the first steps read beside `before`, for `reads.more`. */
    more?: RunReads['more'];
    /** The user wants it although most of the plans is used, so nobody asks for that again. */
    anyway?: boolean;
  };
}

export type WorkflowState = 'working' | 'stuck' | 'done' | 'gaps' | 'stopped';

export interface WorkflowView {
  id: string;
  title: string;
  state: WorkflowState;
  problem: string | null;
  steps: {
    title: string;
    state: 'next' | 'now' | 'done' | 'failed';
    seats: { agent: ProviderId; runId: string | null; insteadOf?: ProviderId }[];
  }[];
  runIds: string[];
  resultRunId: string | null;
  nextAgent: ProviderId | null;
}

/** Decides once, before the start, who does what. `ready`: the agents that can answer, best first. */
export function castWorkflow(_steps: readonly WorkflowStep[], _ready: readonly ProviderId[]): Cast {
  return { seats: [], parts: [] };
}

/** Best first. Whoever has used most of a limit comes last. */
export function orderAgents(
  _prefer: readonly ProviderId[],
  able: readonly ProviderId[],
  _usage: UsageOverview,
): ProviderId[] {
  return [...able];
}

/** What is wrong with the steps, in the words of the app, or null. */
export function workflowProblem(_steps: readonly WorkflowStep[]): string | null {
  return null;
}
