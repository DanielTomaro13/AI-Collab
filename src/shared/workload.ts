import { z } from 'zod';
import {
  ProviderIdSchema,
  type AgentMap,
  type MessageKind,
  type MessageRecord,
  type MessageStatus,
  type ProviderId,
  type RunMode,
  type RunStatus,
} from './types.js';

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

export const WORK_MESSAGE_KINDS = Object.keys(KIND_OF_MESSAGE) as MessageKind[];

/** Undefined for messages that are no agent's work, such as the owner's prompt. */
export function workKindOf(kind: MessageKind): WorkKind | undefined {
  return KIND_OF_MESSAGE[kind];
}

type Place = Pick<MessageRecord, 'queuedAt' | 'gotPlaceAt'>;

/** False while an agent waits for a free place, and for good when it was stopped before it got one. */
export function gotPlace(message: Place): boolean {
  return !message.queuedAt || Boolean(message.gotPlaceAt);
}

/** When the work on a message began: when it was created, or when the agent got its place. */
export function workStart(message: Place & Pick<MessageRecord, 'createdAt'>): number {
  return message.gotPlaceAt ?? message.createdAt;
}

/** Words with a letter or a digit in them, so the signs of Markdown do not count. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** A step in a connection, as far as the owner was asked about it. Without `untilAt` nobody was. */
export interface AskedOwner {
  askedAt: number;
  untilAt?: number | null;
  decidedAt?: number | null;
  endedAt?: number | null;
}

/** How long the owner was waited for, with questions at the same time counted once. */
export function waitedMs(calls: readonly AskedOwner[], now: number): number {
  let until = 0;
  let sum = 0;
  const asked = calls.filter((call) => (call.untilAt ?? null) !== null).sort((a, b) => a.askedAt - b.askedAt);
  for (const { askedAt, decidedAt, endedAt } of asked) {
    const end = decidedAt ?? endedAt ?? now;
    sum += Math.max(0, end - Math.max(askedAt, until));
    until = Math.max(until, end);
  }
  return sum;
}

export interface WorkSpan {
  kind: WorkKind;
  start: number;
  end: number;
}

/**
 * How long one agent worked. Where its steps overlap, the time counts once and is divided between
 * them, so the kinds of work always add up to the total.
 */
export function measureWork(spans: readonly WorkSpan[]): {
  workingMs: number;
  byKind: Partial<Record<WorkKind, number>>;
} {
  const edges = spans
    .filter((span) => span.end > span.start)
    .flatMap(({ kind, start, end }) => [
      { at: start, kind, change: 1 },
      { at: end, kind, change: -1 },
    ])
    .sort((a, b) => a.at - b.at);
  const open: Partial<Record<WorkKind, number>> = {};
  const byKind: Partial<Record<WorkKind, number>> = {};
  let openSteps = 0;
  let workingMs = 0;
  let last = 0;
  for (const { at, kind, change } of edges) {
    if (openSteps > 0 && at > last) {
      workingMs += at - last;
      for (const [k, n] of Object.entries(open) as Array<[WorkKind, number]>) {
        if (n > 0) byKind[k] = (byKind[k] ?? 0) + ((at - last) * n) / openSteps;
      }
    }
    open[kind] = (open[kind] ?? 0) + change;
    openSteps += change;
    last = at;
  }
  return { workingMs, byKind };
}

/** What one agent did in a period, a conversation or a run. */
export interface AgentWork {
  agentId: ProviderId;
  /** Finished steps, those that failed or were stopped included. */
  steps: number;
  /** Steps that did not get to their end: failed, stopped or interrupted. */
  failed: number;
  /** Steps that overlap count once. The step that is going on now is included. */
  workingMs: number;
  /** Words of the texts it wrote, unfinished ones included. */
  words: number;
  inputTokens: number;
  outputTokens: number;
  toolUses: number;
  byKind: Partial<Record<WorkKind, { steps: number; workingMs: number }>>;
  /** How much it should do. Only with a linked AI: `shares` stays a list of the four, as older apps know it. */
  share?: WorkShare;
}

/** One thing an AI did, for its page. Answer of `GET /api/workload/jobs`, newest first. */
export interface AgentJob {
  messageId: string;
  threadId: string;
  threadTitle: string;
  kind: WorkKind;
  status: MessageStatus;
  startedAt: number;
  workingMs: number;
  /** How much of it programs of its own were at work. Missing: it has none, or it is not known. */
  machineMs?: number;
  modelId: string | null;
  /** The title of the task or workflow that did it while nobody was there. Null: the owner asked. */
  byItself: string | null;
}

/** One thing an agent is doing now or will do next in a run that is still going. */
export interface ActiveStep {
  agentId: ProviderId;
  kind: WorkKind;
  /** Title of the part, or null when the kind says enough. */
  title: string | null;
  /** `queued`: it could start, but waits for a free place because too many agents are at work. */
  state: 'working' | 'queued' | 'waiting';
  startedAt: number | null;
  /** While it works: it can only go on after a yes of the owner to a step in a connection. */
  waitsForYes?: boolean;
  /** How much of the time since `startedAt` it waited for a yes. That is no work. */
  waitedMs?: number;
  messageId: string | null;
  /** Set for a part of a team plan: this is what can be handed to another agent. */
  workItemId: string | null;
  /** What has to be finished before a waiting step can start. */
  waitsFor: Array<{ agentId: ProviderId; title: string | null }>;
}

export interface ActiveRun {
  runId: string;
  threadId: string;
  threadTitle: string;
  mode: RunMode;
  /** The name of the saved team that does it. */
  team?: string;
  /** How many agents take part, those that are done included. */
  agentCount: number;
  status: RunStatus;
  startedAt: number;
  steps: ActiveStep[];
  /** Steps of linked AIs and those that wait for one. In a list of their own because older apps know only the four. */
  linkedSteps?: ActiveStep[];
}

/**
 * How much the owner wants an agent to do. It guides Auto and team plans only: an agent that the
 * owner selects or names always takes part.
 */
export const WORK_SHARES = ['less', 'normal', 'more'] as const;
export const WorkShareSchema = z.enum(WORK_SHARES);
export type WorkShare = z.infer<typeof WorkShareSchema>;

/** The periods that can be asked for. One day is today, in the server's time zone. */
export const WORKLOAD_DAYS = [1, 7, 30] as const;
export type WorkloadDays = (typeof WORKLOAD_DAYS)[number];

/** Answer of `GET /api/workload`. */
export interface WorkloadOverview {
  /** Start of the period, or of the conversation when one was asked for. */
  since: number;
  /** Runs that are going on now, in every conversation. */
  now: ActiveRun[];
  /** Every agent the app knows, in their usual order, also those that did nothing. */
  agents: AgentWork[];
  /** Linked AIs, in a list of their own because older apps know only the four. */
  linked?: AgentWork[];
  /** Working time per day, oldest first, for days in the server's time zone. Empty for one conversation. */
  days: Array<{ day: string; workingMs: AgentMap<number> }>;
  shares: AgentMap<WorkShare>;
}

/** Body of `PUT /api/workload/share/:provider`. */
export const WorkSharePatchSchema = z.object({ share: WorkShareSchema });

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
