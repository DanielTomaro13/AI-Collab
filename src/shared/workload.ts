import { z } from 'zod';
import { ProviderIdSchema, type MessageKind, type ProviderId, type RunMode, type RunStatus } from './types.js';

/** What an agent was doing, in the terms the owner sees. */
export const WORK_KINDS = ['answer', 'plan', 'part', 'question', 'review', 'revision', 'merge'] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

const KIND_OF_MESSAGE: Partial<Record<MessageKind, WorkKind>> = {
  reply: 'answer',
  relay_step: 'part',
  subtask: 'part',
  team_plan: 'plan',
  team_answer: 'question',
  critique: 'review',
  team_review: 'review',
  team_revision: 'revision',
  synthesis: 'merge',
  team_converge: 'merge',
};

/** Undefined for messages that are no agent's work, such as the owner's prompt. */
export function workKindOf(kind: MessageKind): WorkKind | undefined {
  return KIND_OF_MESSAGE[kind];
}

/** What one agent did in a period, a conversation or a run. */
export interface AgentWork {
  agentId: ProviderId;
  /** Finished steps, failed ones included. */
  steps: number;
  failed: number;
  workingMs: number;
  inputTokens: number;
  outputTokens: number;
  toolUses: number;
  byKind: Partial<Record<WorkKind, { steps: number; workingMs: number }>>;
}

/** One thing an agent is doing now or will do next in a run that is still going. */
export interface ActiveStep {
  agentId: ProviderId;
  kind: WorkKind;
  /** Title of the part, or null when the kind says enough. */
  title: string | null;
  state: 'working' | 'waiting';
  startedAt: number | null;
  messageId: string | null;
  /** Set for a part of a team plan: this is what can be handed to another agent. */
  workItemId: string | null;
}

export interface ActiveRun {
  runId: string;
  threadId: string;
  threadTitle: string;
  mode: RunMode;
  status: RunStatus;
  startedAt: number;
  steps: ActiveStep[];
}

/**
 * How much the owner wants an agent to do. It guides Auto and team plans only: an agent that the
 * owner selects or names always takes part.
 */
export const WORK_SHARES = ['less', 'normal', 'more'] as const;
export const WorkShareSchema = z.enum(WORK_SHARES);
export type WorkShare = z.infer<typeof WorkShareSchema>;

/** Answer of `GET /api/workload`. */
export interface WorkloadOverview {
  /** Start of the period, or of the conversation when one was asked for. */
  since: number;
  /** Runs that are going on now, in every conversation. */
  now: ActiveRun[];
  agents: AgentWork[];
  /** Working time per day, oldest first, for days in the server's time zone. Empty for one conversation. */
  days: Array<{ day: string; workingMs: Partial<Record<ProviderId, number>> }>;
  shares: Record<ProviderId, WorkShare>;
}

/** Something one agent asked a teammate during a team run. */
export interface TeamQuestion {
  id: string;
  runId: string;
  from: ProviderId;
  to: ProviderId;
  question: string;
  /** Null until it is answered, or when no answer came. */
  answer: string | null;
  /** The teammate's `team_answer` message. */
  answerMessageId: string | null;
  createdAt: number;
}

/** Body of `POST /api/runs/:id/work-items/:itemId/assign`. */
export const AssignWorkSchema = z.object({
  owner: ProviderIdSchema,
});
